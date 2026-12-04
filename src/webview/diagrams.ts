/**
 * 코드로 쓰고 그림으로 보는 블록(mermaid 등)의 공통 렌더링.
 *
 * - 렌더러는 코드블록 언어 이름으로 등록한다. 새 문법은 RENDERERS 에 하나 추가하면
 *   WYSIWYG 편집기, 마크다운 모드 미리보기, diff 화면에 모두 적용된다.
 * - 렌더러 라이브러리는 크기가 커서 그 문법이 처음 나올 때 불러온다.
 * - 그림은 화면에만 그리고 원문 코드는 건드리지 않는다.
 */

interface DiagramRenderer {
  /**
   * SVG 문자열을 돌려준다. 문법 오류면 Error 를 던진다.
   * SVG 안의 id(화살표 marker, 스타일 등)는 모두 id 로 시작해야 한다. 같은 그림을 화면 여러 곳에 넣을 때
   * id 를 바꿔 서로 겹치지 않게 한다 (겹치면 url(#…) 이 숨겨진 쪽을 가리켜 화살표가 사라진다)
   */
  render(code: string, dark: boolean, id: string): Promise<string>;
}

// 번들 스크립트(editor.js / diff.js)가 처음 실행될 때만 currentScript 를 알 수 있으므로 지금 기록해 둔다.
// 렌더러 스크립트는 같은 폴더에서, CSP 를 통과하도록 같은 nonce 로 불러온다
const currentScript = document.currentScript as HTMLScriptElement | null;
const scriptBase = currentScript?.src || location.href;
const scriptNonce = currentScript?.nonce;

const loadedScripts = new Map<string, Promise<void>>();
function loadScript(name: string): Promise<void> {
  let p = loadedScripts.get(name);
  if (!p) {
    p = new Promise<void>((resolve, reject) => {
      const s = document.createElement('script');
      s.src = new URL(name, scriptBase).href;
      if (scriptNonce) s.nonce = scriptNonce;
      s.onload = () => resolve();
      s.onerror = () => reject(new Error(`${name} 을(를) 불러오지 못했습니다`));
      document.head.appendChild(s);
    });
    // 실패하면 다음에 다시 시도할 수 있도록 기록을 지운다
    p.catch(() => loadedScripts.delete(name));
    loadedScripts.set(name, p);
  }
  return p;
}

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, code: string): Promise<{ svg: string }>;
}

let mermaidTheme: string | undefined;

const mermaidRenderer: DiagramRenderer = {
  async render(code, dark, id) {
    await loadScript('mermaid.min.js');
    const mermaid = (window as unknown as { mermaid: MermaidApi }).mermaid;
    const theme = dark ? 'dark' : 'default';
    if (mermaidTheme !== theme) {
      mermaid.initialize({
        startOnLoad: false,
        // 문서에 든 HTML·스크립트를 실행하지 않는다
        securityLevel: 'strict',
        theme,
        // 오류가 나면 mermaid 가 문서에 오류 그림을 붙이지 않고 예외만 던지게 한다
        suppressErrorRendering: true,
      });
      mermaidTheme = theme;
    }
    const { svg } = await mermaid.render(id, code);
    return svg;
  },
};

/** 언어 이름(소문자) → 렌더러 */
const RENDERERS: Record<string, DiagramRenderer> = {
  mermaid: mermaidRenderer,
};

/** 그림으로 보여줄 코드블록 언어면 렌더러 키, 아니면 undefined */
export function diagramLanguage(language: string | null | undefined): string | undefined {
  const key = (language ?? '').trim().split(/\s+/)[0].toLowerCase();
  return key && Object.prototype.hasOwnProperty.call(RENDERERS, key) ? key : undefined;
}

export const isDark = () =>
  document.body.classList.contains('vscode-dark') || document.body.classList.contains('vscode-high-contrast');

// 렌더러는 한 번에 하나씩 돌린다 (mermaid 는 동시에 여러 개를 그리면 서로 꼬일 수 있다)
let queue: Promise<unknown> = Promise.resolve();
interface Rendered {
  svg: string;
  id: string;
}
const cache = new Map<string, Promise<Rendered>>();
let renderSeq = 0;
let instanceSeq = 0;
const CACHE_LIMIT = 200;

/** 같은 코드는 다시 그리지 않는다 (편집기가 노드를 다시 만들 때 깜빡이지 않도록) */
function renderSvg(lang: string, code: string, dark: boolean): Promise<Rendered> {
  const key = `${lang}\n${dark ? 'dark' : 'light'}\n${code}`;
  let p = cache.get(key);
  if (!p) {
    // 다른 id 의 앞부분이 되지 않도록 끝에 x 를 붙인다 (mdd1x 는 mdd11x 에 들어 있지 않다)
    const id = `mdd${++renderSeq}x`;
    p = queue.then(async () => ({ svg: await RENDERERS[lang].render(code, dark, id), id }));
    queue = p.catch(() => undefined);
    cache.set(key, p);
    // 불러오기 실패는 다음에 다시 시도한다
    p.catch((e) => /불러오지 못했/.test(String(e?.message)) && cache.delete(key));
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
  }
  return p;
}

const settled = new Map<string, Rendered>();

/** 화면에 넣을 SVG. 넣을 때마다 id 를 새로 붙인다 */
const instantiate = ({ svg, id }: Rendered) => svg.split(id).join(`${id}-${++instanceSeq}`);

// ---------------------------------------------------------------------------
// 그림 상자
// ---------------------------------------------------------------------------

interface BoxState {
  lang: string;
  code: string;
  dark: boolean;
  /** 마지막으로 요청한 렌더링. 늦게 끝난 이전 렌더링 결과는 버린다 */
  token: number;
}
const boxState = new WeakMap<HTMLElement, BoxState>();
/** 테마가 바뀌면 다시 그릴 상자들 */
const liveBoxes = new Set<HTMLElement>();
let tokenSeq = 0;

/** 그림을 그릴 상자. 그림(.md-diagram-svg)과 오류 메시지(.md-diagram-error)를 담는다 */
export function createDiagramBox(className = ''): HTMLElement {
  const box = document.createElement('div');
  box.className = `md-diagram ${className}`.trim();
  // 오류 메시지는 코드 바로 아래(그림 위)에 둬서 고치는 곳 가까이 보이게 한다
  box.innerHTML = '<div class="md-diagram-error" hidden></div><div class="md-diagram-svg"></div>';
  return box;
}

/**
 * 상자에 코드를 그린다. 같은 코드면 아무것도 하지 않는다.
 * 문법 오류면 마지막으로 그린 그림을 흐리게 두고 오류 메시지를 보여준다.
 */
export function updateDiagramBox(box: HTMLElement, lang: string, code: string): void {
  const dark = isDark();
  const prev = boxState.get(box);
  if (prev && prev.lang === lang && prev.code === code && prev.dark === dark) return;
  const token = ++tokenSeq;
  boxState.set(box, { lang, code, dark, token });
  liveBoxes.add(box);

  const svgEl = box.querySelector<HTMLElement>('.md-diagram-svg')!;
  const errEl = box.querySelector<HTMLElement>('.md-diagram-error')!;
  if (!code.trim()) {
    svgEl.innerHTML = '';
    errEl.hidden = true;
    box.classList.remove('has-error', 'pending');
    box.classList.add('empty');
    box.dataset.placeholder = `빈 ${lang} 다이어그램`;
    return;
  }
  box.classList.remove('empty');
  const key = `${lang}\n${dark ? 'dark' : 'light'}\n${code}`;
  const ready = settled.get(key);
  if (ready !== undefined) {
    // 이미 그린 적이 있는 코드는 바로 넣는다
    svgEl.innerHTML = instantiate(ready);
    errEl.hidden = true;
    box.classList.remove('has-error', 'pending');
    return;
  }
  // 처음 그릴 때만 '그리는 중' 으로 보인다. 다시 그릴 때는 이전 그림을 그대로 둔다
  if (!svgEl.firstChild) box.classList.add('pending');
  renderSvg(lang, code, dark).then(
    (rendered) => {
      settled.set(key, rendered);
      if (settled.size > CACHE_LIMIT) settled.delete(settled.keys().next().value!);
      if (boxState.get(box)?.token !== token) return;
      svgEl.innerHTML = instantiate(rendered);
      errEl.hidden = true;
      box.classList.remove('has-error', 'pending');
      box.dispatchEvent(new CustomEvent('md-diagram-rendered', { bubbles: true }));
    },
    (e: unknown) => {
      if (boxState.get(box)?.token !== token) return;
      errEl.textContent = errorMessage(e);
      errEl.hidden = false;
      box.classList.remove('pending');
      box.classList.add('has-error');
      box.dispatchEvent(new CustomEvent('md-diagram-rendered', { bubbles: true }));
    },
  );
}

function errorMessage(e: unknown): string {
  const msg = (e as { message?: string; str?: string })?.message ?? (e as { str?: string })?.str ?? String(e);
  return msg.trim() || '다이어그램을 그리지 못했습니다';
}

// VS Code 테마가 바뀌면 화면에 있는 그림을 새 테마로 다시 그린다
let themeDark = isDark();
new MutationObserver(() => {
  if (isDark() === themeDark) return;
  themeDark = isDark();
  for (const box of liveBoxes) {
    const s = boxState.get(box);
    if (!box.isConnected || !s) {
      liveBoxes.delete(box);
      continue;
    }
    updateDiagramBox(box, s.lang, s.code);
  }
}).observe(document.body, { attributes: true, attributeFilter: ['class'] });

// ---------------------------------------------------------------------------
// 렌더링된 HTML 의 코드블록 (마크다운 모드 미리보기, diff 화면)
// ---------------------------------------------------------------------------

/** 렌더링된 <code> 의 언어: Toast 미리보기는 data-language, markdown-it 은 class="language-xxx" */
function renderedLanguage(code: HTMLElement): string | undefined {
  const lang = code.dataset.language ?? /(?:^|\s)language-(\S+)/.exec(code.className)?.[1];
  return diagramLanguage(lang);
}

/** diff 표시(<ins>/<del>)를 뺀 원본 또는 수정본 코드 */
function codeText(code: HTMLElement, which: 'old' | 'new'): string {
  if (!code.querySelector('ins, del')) return code.textContent ?? '';
  const clone = code.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(which === 'old' ? 'ins' : 'del').forEach((e) => e.remove());
  return clone.textContent ?? '';
}

export interface EnhanceOptions {
  /**
   * diff 화면의 수정된 블록: 그림 아래에 코드 diff 도 보여준다.
   * 'old' / 'new' 는 한쪽 그림만, 'both' 는 원본·수정본 그림을 나란히 그린다 (inline 보기)
   */
  changed?: 'old' | 'new' | 'both';
}

/**
 * root 안의 그림 코드블록(<pre><code>)을 그림으로 바꿔 보여준다.
 * 원래 <pre> 안에 그림 상자를 넣고 코드는 숨긴다. 미리보기가 <pre> 를 새로 만들면 그림도 함께 사라지므로
 * 남는 찌꺼기가 없다. 여러 번 불러도 바뀐 것만 다시 그린다.
 */
export function enhanceRenderedDiagrams(root: ParentNode, opts: EnhanceOptions = {}): void {
  root.querySelectorAll<HTMLElement>('pre > code').forEach((code) => {
    const lang = renderedLanguage(code);
    const pre = code.parentElement!;
    if (!lang) return;
    pre.classList.add('md-diagram-host');
    pre.classList.toggle('md-diagram-changed', !!opts.changed);
    const sides: Array<'old' | 'new'> = opts.changed === 'both' ? ['old', 'new'] : [opts.changed === 'old' ? 'old' : 'new'];
    let wrap = pre.querySelector<HTMLElement>(':scope > .md-diagram-wrap');
    if (!wrap || wrap.dataset.sides !== sides.join(',')) {
      wrap?.remove();
      wrap = document.createElement('div');
      wrap.className = 'md-diagram-wrap';
      wrap.dataset.sides = sides.join(',');
      wrap.contentEditable = 'false';
      for (const side of sides) {
        const box = createDiagramBox(`side-${side}`);
        if (opts.changed === 'both') box.dataset.label = side === 'old' ? '원본' : '수정본';
        wrap.appendChild(box);
      }
      pre.insertBefore(wrap, code);
    }
    wrap.querySelectorAll<HTMLElement>(':scope > .md-diagram').forEach((box, k) => {
      updateDiagramBox(box, lang, codeText(code, sides[k]).replace(/\n$/, ''));
    });
  });
}
