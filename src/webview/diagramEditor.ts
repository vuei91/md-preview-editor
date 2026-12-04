import type Editor from '@toast-ui/editor';
import type { Node as PmNode } from 'prosemirror-model';
import { Plugin, PluginKey, TextSelection, type EditorState } from 'prosemirror-state';
import { Decoration, DecorationSet, type EditorView, type NodeView, type NodeViewConstructor } from 'prosemirror-view';
import { createDiagramBox, diagramLanguage, enhanceRenderedDiagrams, updateDiagramBox } from './diagrams';

/**
 * 편집기(Toast UI Editor)에서 그림 코드블록(mermaid 등)을 그림으로 보여준다.
 *
 * WYSIWYG: 평소에는 그림만 보이고, 그림을 더블클릭하거나 `</>` 버튼을 누르면
 * 코드가 그림 위에 나타나 바로 고칠 수 있다. 입력하는 동안 그림도 다시 그린다. 커서가 블록 밖으로 나가거나
 * Esc 를 누르면 다시 그림만 보인다.
 * 코드는 편집기 본문의 코드블록 그대로라서 실행취소와 변경 반영(서식 보존)이 다른 블록과 똑같이 동작한다.
 *
 * 마크다운 모드: 오른쪽 미리보기의 코드블록을 그림으로 바꾼다.
 */

const EDITING_CLASS = 'md-diagram-editing';
const focusKey = new PluginKey<boolean>('mdDiagramFocus');

/** 커서가 든 그림 코드블록의 위치 */
function diagramAtCursor(state: EditorState): { pos: number; node: PmNode } | undefined {
  const { $from, $to } = state.selection;
  const block = $from.parent;
  if (block.type.name !== 'codeBlock' || !$from.sameParent($to) || !diagramLanguage(block.attrs.language)) return undefined;
  return { pos: $from.before(), node: block };
}

/** 커서가 든 그림 코드블록에 편집 중 표시를 단다. 편집기에 포커스가 없으면 그림만 보인다 */
function editingDecorations(state: EditorState): DecorationSet | null {
  const block = focusKey.getState(state) ? diagramAtCursor(state) : undefined;
  if (!block) return null;
  return DecorationSet.create(state.doc, [Decoration.node(block.pos, block.pos + block.node.nodeSize, { class: EDITING_CLASS })]);
}

/** 커서를 그림 코드블록 바로 뒤로 옮겨 다시 그림만 보이게 한다. 뒤에 글을 쓸 곳이 없으면 포커스를 뺀다 */
function leaveDiagram(view: EditorView): boolean {
  const block = diagramAtCursor(view.state);
  if (!block) return false;
  const { state } = view;
  const sel = TextSelection.findFrom(state.doc.resolve(block.pos + block.node.nodeSize), 1, true);
  if (sel) view.dispatch(state.tr.setSelection(sel).scrollIntoView());
  else (view.dom as HTMLElement).blur();
  return true;
}

const diagramPlugin = new Plugin<boolean>({
  key: focusKey,
  state: {
    init: () => false,
    apply: (tr, focused) => tr.getMeta(focusKey) ?? focused,
  },
  props: {
    decorations: editingDecorations,
    // 키 입력은 편집기 본문(contenteditable)으로 들어오므로 NodeView 가 아니라 여기서 받는다
    handleKeyDown: (view, e) => e.key === 'Escape' && !e.isComposing && leaveDiagram(view),
    handleDOMEvents: {
      focus: (view) => (setFocused(view, true), false),
      blur: (view) => (setFocused(view, false), false),
    },
  },
});

function setFocused(view: EditorView, focused: boolean): void {
  if (focusKey.getState(view.state) === focused) return;
  view.dispatch(view.state.tr.setMeta(focusKey, focused).setMeta('addToHistory', false));
}

const RENDER_DELAY = 300;

/** 그림 코드블록. 코드(contentDOM)는 편집기 본문이고, 그림은 편집기가 건드리지 않는 장식이다 */
class DiagramBlockView implements NodeView {
  dom: HTMLElement;
  contentDOM: HTMLElement;
  private box: HTMLElement;
  private timer: number | undefined;
  private langInput: HTMLElement | undefined;

  constructor(
    private node: PmNode,
    private view: EditorView,
    private getPos: () => number | undefined,
  ) {
    const lang = String(node.attrs.language ?? '');
    // Toast 기본 코드블록과 같은 구조·클래스 (언어 표시, 코드 스타일을 그대로 쓴다)
    this.dom = document.createElement('div');
    this.dom.className = 'toastui-editor-ww-code-block md-diagram-block';
    this.dom.dataset.language = lang;
    const pre = document.createElement('pre');
    this.contentDOM = document.createElement('code');
    this.contentDOM.dataset.language = lang;
    pre.appendChild(this.contentDOM);

    this.box = createDiagramBox();
    this.box.contentEditable = 'false';
    this.box.title = '더블클릭하여 코드 편집';
    const edit = document.createElement('button');
    edit.type = 'button';
    edit.className = 'md-diagram-edit';
    edit.title = '코드 편집 (그림을 더블클릭해도 됩니다)';
    edit.textContent = '</> 코드';
    this.box.appendChild(edit);

    this.dom.append(pre, this.box);

    // 그림을 눌러도 편집기가 커서를 옮기지 않게 한다 (그림 쪽 이벤트는 stopEvent 로 편집기에서 뺀다)
    this.box.addEventListener('mousedown', (e) => e.preventDefault());
    this.box.addEventListener('dblclick', (e) => {
      e.preventDefault();
      this.openCode();
    });
    edit.addEventListener('click', (e) => {
      e.preventDefault();
      this.openCode();
    });
    // 언어 표시(오른쪽 위 꼬리표)를 누르면 언어를 바꾼다 (Toast 기본 코드블록과 같은 동작)
    this.dom.addEventListener('click', (e) => {
      if (e.target === this.dom && getComputedStyle(this.dom, '::after').backgroundImage !== 'none') this.editLanguage();
    });
    this.draw();
  }

  private draw(): void {
    updateDiagramBox(this.box, diagramLanguage(this.node.attrs.language)!, this.node.textContent);
  }

  /** 코드를 펼치고 코드 끝에 커서를 둔다 */
  private openCode(): void {
    const pos = this.getPos();
    if (pos === undefined) return;
    const { state } = this.view;
    const end = pos + 1 + this.node.content.size;
    this.view.focus();
    this.view.dispatch(state.tr.setSelection(TextSelection.create(state.doc, end)).scrollIntoView());
  }

  private editLanguage(): void {
    if (this.langInput) return;
    const wrapper = document.createElement('span');
    wrapper.className = 'toastui-editor-ww-code-block-language';
    const input = document.createElement('input');
    input.type = 'text';
    input.value = String(this.node.attrs.language ?? '');
    wrapper.appendChild(input);
    this.view.dom.parentElement!.appendChild(wrapper);
    const rect = this.dom.getBoundingClientRect();
    Object.assign(wrapper.style, { top: `${rect.top + 10}px`, left: `${rect.right - wrapper.clientWidth - 10}px` });
    this.langInput = wrapper;
    let done = false;
    const apply = () => {
      if (done) return;
      done = true;
      wrapper.remove();
      this.langInput = undefined;
      const pos = this.getPos();
      if (pos !== undefined && input.value !== this.node.attrs.language) {
        this.view.dispatch(this.view.state.tr.setNodeMarkup(pos, null, { ...this.node.attrs, language: input.value }));
      }
    };
    input.addEventListener('blur', apply);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        apply();
      } else if (e.key === 'Escape') {
        input.value = String(this.node.attrs.language ?? '');
        apply();
      }
    });
    window.setTimeout(() => input.focus());
  }

  update(node: PmNode): boolean {
    // 언어가 바뀌면 노드를 새로 만든다 (그림이 아닌 언어면 Toast 기본 코드블록으로)
    if (!node.sameMarkup(this.node)) return false;
    const changed = node.textContent !== this.node.textContent;
    this.node = node;
    if (changed) {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.draw(), RENDER_DELAY);
    }
    return true;
  }

  /** 블록 안의 마우스 이벤트는 편집기가 처리하지 않는다 (Toast 기본 코드블록과 같다). 키 입력은 편집기 본문으로 들어오므로 영향이 없다 */
  stopEvent(): boolean {
    return true;
  }

  /** 그림을 그리느라 바뀐 DOM 은 편집기 내용이 아니다 */
  ignoreMutation(m: MutationRecord | { type: 'selection'; target: globalThis.Node }): boolean {
    if (m.type === 'selection') return false;
    return !this.contentDOM.contains(m.target);
  }

  destroy(): void {
    window.clearTimeout(this.timer);
    this.langInput?.remove();
  }
}

interface ToastInternals {
  wwEditor?: { view?: EditorView };
}

/** Toast 편집기에 그림 코드블록 표시를 붙인다. 편집기를 만든 직후 한 번 부른다 */
export function installDiagrams(editor: Editor): void {
  const view = (editor as unknown as ToastInternals).wwEditor?.view;
  if (view) {
    // Esc 를 Toast 의 다른 키 처리보다 먼저 받도록 맨 앞에 둔다
    view.updateState(view.state.reconfigure({ plugins: [diagramPlugin, ...view.state.plugins] }));
    // Toast 는 코드블록 NodeView 를 편집기 직접 속성으로 넣으므로 플러그인으로는 바꿀 수 없다. 기본 코드블록을 감싼다
    const nodeViews = { ...(view.props.nodeViews ?? {}) } as Record<string, NodeViewConstructor>;
    const fallback = nodeViews.codeBlock;
    if (fallback) {
      nodeViews.codeBlock = (node, v, getPos, outer, inner) =>
        diagramLanguage(node.attrs.language) ? new DiagramBlockView(node, v, getPos) : fallback(node, v, getPos, outer, inner);
      view.setProps({ nodeViews });
    }
    if (view.hasFocus()) setFocused(view, true);
  }

  // 마크다운 모드의 오른쪽 미리보기
  const { mdPreview } = editor.getEditorElements();
  const enhance = () => enhanceRenderedDiagrams(mdPreview);
  editor.on('afterPreviewRender', enhance);
  editor.on('changeMode', enhance);
  enhance();
}
