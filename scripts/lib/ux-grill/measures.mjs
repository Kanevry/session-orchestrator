/**
 * ux-grill/measures.mjs — Browser-side measurement scripts + pure classifiers.
 *
 * Leaf module: no imports at all (not even `./schema.mjs`) and no I/O. It ships
 * two kinds of thing:
 *
 *  1. `*_EVAL` constants — JavaScript SOURCE STRINGS handed verbatim to
 *     `agent-browser eval` (0.37.1). They run in the PAGE, so they cannot
 *     import anything; every threshold they need is inlined and pinned against
 *     the exported constants by the measures test suite.
 *  2. Pure functions — `classifyTargetSize`, `hasHorizontalOverflow`,
 *     `titleMatches`, `parseEvalOutput` — used by `collect.mjs` in node.
 *
 * This module NEVER builds findings. `collect.mjs` turns a measurement plus a
 * classifier verdict into a finding via `makeFinding()` from `./schema.mjs`.
 *
 * ## `agent-browser eval` output contract (measured 2026-09-12, v0.37.1)
 *
 * The tool evaluates the script and prints the completion value **already
 * JSON-serialised** (pretty-printed, multi-line):
 *
 * ```
 * $ printf '(() => ({n: window.innerWidth}))()' | agent-browser eval --stdin
 * {
 *   "n": 1280
 * }
 * $ agent-browser eval "document.title"
 * ""
 * ```
 *
 * Two consequences, both load-bearing for the shapes below:
 *  - The evals return plain values/objects, NOT `JSON.stringify(...)`. Returning
 *    a JSON string would print a *quoted, escaped* string (measured:
 *    `(() => JSON.stringify({n:1}))()` printed `"{\"n\":1}"`), forcing a double
 *    parse on every read.
 *  - Multi-line output is normal, so {@link parseEvalOutput} parses the WHOLE
 *    trimmed stdout, never the last line. It still tolerates the
 *    double-encoded shape, because a page that itself returns a JSON string is
 *    indistinguishable from the quoted form at the stdout boundary.
 *
 * Pass these strings via `eval --stdin` (heredoc) or `eval -b <base64>` — the
 * tool's own guidance ("Inline `agent-browser eval "..."` works only for simple
 * expressions"); {@link TARGET_SIZE_EVAL} contains quotes and brackets.
 *
 * Spec: docs/prd/2026-09-12-ux-grill.md § 2 S2/S3, § 3 AC "Stufe 1".
 *
 * Exports:
 *   TARGET_SIZE_FLOOR_PX, TARGET_SIZE_TARGET_PX, INTERACTIVE_TARGET_SELECTOR,
 *   TARGET_SIZE_MAX_ENTRIES, SELECTOR_MAX_DEPTH, SELECTOR_MAX_LENGTH,
 *   OVERFLOW_TOLERANCE_PX,
 *   TARGET_SIZE_EVAL, OVERFLOW_EVAL, VIEWPORT_WIDTH_EVAL,
 *   classifyTargetSize(), hasHorizontalOverflow(), titleMatches(),
 *   parseEvalOutput()
 */

/**
 * WCAG 2.2 SC 2.5.8 **Target Size (Minimum)**, AA: pointer targets must be at
 * least 24 × 24 CSS px. Below this is `target-size-floor` → severity `high`
 * (PRD § 2 S3).
 * @type {number}
 */
export const TARGET_SIZE_FLOOR_PX = 24;

/**
 * WCAG 2.1 SC 2.5.5 **Target Size (Enhanced)**, AAA: 44 × 44 CSS px. A target
 * at or above {@link TARGET_SIZE_FLOOR_PX} but below this is
 * `target-size-target` → severity `medium` (PRD § 2 S3 row "24–43 px").
 * @type {number}
 */
export const TARGET_SIZE_TARGET_PX = 44;

/**
 * THE population of interactive targets the size check runs over. Anything not
 * matched here is not measured and therefore cannot produce a finding — state
 * this list whenever a `target-size-*` count is reported (the count is
 * meaningless without its denominator).
 *
 * Deliberately syntactic (tags + explicit ARIA roles), not "everything with a
 * click handler": a listener attached in JS is invisible to a static query, so
 * a handler-based population would be unreproducible run to run — and
 * reproducibility is the AC ("Fingerprint-Mengen beider findings.jsonl
 * identisch"). `input[type=hidden]` is excluded at the selector level because
 * it has no box at all.
 * @type {string}
 */
export const INTERACTIVE_TARGET_SELECTOR = [
  'a[href]',
  'button',
  'input:not([type=hidden])',
  'select',
  'textarea',
  '[role=button]',
  '[role=link]',
  '[role=menuitem]',
  '[role=tab]',
  '[role=checkbox]',
  '[role=radio]',
  '[role=switch]',
  'summary',
  'label[for]',
].join(', ');

/**
 * Ceiling on non-exempt undersized targets returned by {@link TARGET_SIZE_EVAL}.
 * Each becomes a fingerprinted finding and an issue candidate.
 * Revisit if a real route legitimately exceeds it — the eval reports
 * `truncated: true` so the condition is observable rather than silent.
 * @type {number}
 */
export const TARGET_SIZE_MAX_ENTRIES = 200;

/**
 * Maximum ancestor levels walked when building a target's CSS path.
 *
 * BV-004 — deliberate simplification. CEILING: 5 `:nth-of-type()` steps
 * uniquely identify a target on a normally-nested page and keep the generated
 * selector inside {@link SELECTOR_MAX_LENGTH}; the walk also stops early at the
 * first stable `id`. It does NOT guarantee uniqueness — two sibling subtrees
 * that differ only ABOVE level 5 produce the same path, hence the same
 * fingerprint, and collapse into one finding.
 * REVISIT TRIGGER: a real run reporting fewer `target-size-*` findings than the
 * eval's own `targets[]` length (the collapse becoming observable), or a target
 * app whose interactive elements routinely sit deeper than 5 levels below their
 * nearest `id`.
 * @type {number}
 */
export const SELECTOR_MAX_DEPTH = 5;

/**
 * Hard cap on a generated selector. The selector is the third segment of a
 * finding locator (`route|viewport|selector`) which `schema.mjs` truncates at
 * `LOCATOR_MAX_LENGTH` (256) BEFORE fingerprinting; keeping the selector well
 * under that leaves the route and viewport segments intact, so two findings on
 * different routes cannot collapse onto one fingerprint.
 *
 * BV-004 — deliberate simplification. CEILING: 160 leaves ≥ 96 chars of the
 * 256-char locator for `route|viewport|`, which covers every route/viewport
 * label the manifest schema admits. Over-long paths are TRUNCATED FROM THE LEFT
 * (the eval keeps the tail, i.e. the element and its nearest ancestors), so a
 * selector longer than this loses its outermost context and two deeply-nested
 * targets sharing a tail can fingerprint alike.
 * REVISIT TRIGGER: a route or viewport label pushing the assembled locator past
 * `LOCATOR_MAX_LENGTH` (256) in `schema.mjs`, which would start truncating the
 * SELECTOR segment a second time — raise 256 there rather than lowering 160 here.
 * @type {number}
 */
export const SELECTOR_MAX_LENGTH = 160;

/**
 * Subpixel tolerance for the horizontal-overflow comparison, see
 * {@link hasHorizontalOverflow}.
 *
 * BV-004 — deliberate simplification, stated AT the constant rather than only
 * in `skills/ux-grill/rubric-v2.md` § horizontal-overflow (which now points
 * here). The tolerance applies only to a FRACTIONAL excess (#2353): inside the
 * band `viewportWidth < scrollWidth <= viewportWidth + 1` the page is silent only
 * when the measured `contentRight` lies strictly below `viewportWidth + 1`, i.e.
 * the extent is a sub-pixel bleed that `scrollWidth` rounded up. Introduced in
 * 6ee0cc44 as a precaution (no false alarm is recorded in that commit, the
 * PRD or the tests); until #2353 it
 * applied to the integer pair and so hid a whole-pixel overflow (321/320).
 * CEILING: `contentRight` sees element boxes, not text ink, and it is a fixed
 * 1 CSS px (not a ratio) — if the walk finds a sub-pixel box while the real
 * overflow is text ink, the page stays silent. It stops only below an
 * `overflow-x` clip: boxes under `clip-path` or `contain: paint` still count,
 * which errs toward reporting (a clipped wide box in the band yields a finding).
 * `html`'s own box is not measured. Recordings without `contentRight` keep the old
 * integer-only verdict.
 * REVISIT TRIGGER: a run reporting `horizontal-overflow` on a page with no
 * scrollbar (tolerance too small) or missing a visible scrollbar (too large) —
 * both are observable from the recorded `scrollWidth`/`viewportWidth`/
 * `contentRight` evidence.
 * @type {number}
 */
export const OVERFLOW_TOLERANCE_PX = 1;

/**
 * Classify a measured target box against the WCAG thresholds.
 *
 * BOTH axes are checked (PRD § 2 S3: "beide Achsen geprüft") — the smaller axis
 * decides, because a 147 × 20 px button is as hard to hit as a 20 × 20 one.
 *
 * Population note: this classifies a box that the caller has ALREADY decided is
 * a rendered, visible, interactive target. It knows nothing about visibility —
 * feeding it a hidden element's rect yields a verdict for an element that must
 * never produce a finding.
 *
 * @param {{width?: number, height?: number}} box - CSS-pixel box dimensions.
 * @returns {'floor'|'target'|null} `'floor'` when either axis is below
 *   {@link TARGET_SIZE_FLOOR_PX}; `'target'` when either axis is below
 *   {@link TARGET_SIZE_TARGET_PX}; otherwise `null` (compliant). Non-finite or
 *   missing input returns `null`: an unmeasurable box is not evidence of a
 *   violation, and a NaN comparison would otherwise silently read as "not
 *   below" anyway.
 */
export function classifyTargetSize({ width, height } = {}) {
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
  if (width < TARGET_SIZE_FLOOR_PX || height < TARGET_SIZE_FLOOR_PX) return 'floor';
  if (width < TARGET_SIZE_TARGET_PX || height < TARGET_SIZE_TARGET_PX) return 'target';
  return null;
}

/**
 * Page-side target-size measurement.
 *
 * Returns `{ targets: Array<{selector, tag, width, height, class, verdict}>,
 * scanned: number, truncated: boolean, exempt_budget_exhausted: boolean }`.
 * The budget flag indicates that exemption checks were skipped or cut short.
 * Undersized targets include boolean
 * `exempt.inline` and `exempt.hit_area` flags. A verified hit area can still
 * have a `target` verdict when only the 24 px minimum is met.
 * Ordinary compliant targets are omitted. `scanned` is the size
 * of the population actually inspected — `collect.mjs` needs the denominator.
 * When `truncated` is `true` the scan stopped at the cap, so `scanned` is a
 * partial denominator and must be reported as such.
 *
 * Exclusions (an excluded element can never produce a finding):
 *  - zero-area rect, `display: none`, `visibility: hidden`
 *  - rect with either axis ≤ 1 CSS px and `clip`, `clip-path` or `overflow: hidden`
 *  - computed `opacity: 0` on the element or any ancestor (opacity does not
 *    inherit as a computed value, so the ancestor walk is required)
 *  - `aria-hidden="true"` or `inert` on the element or any ancestor
 *  - the custom-select pattern (PRD § 3 AC): a `select`/`input` that is ≤ 1 × 1
 *    px, sits off-screen, or is covered by another element at its centre point
 *    inside the viewport (hit testing cannot see below the fold, see
 *    `isOffscreenOrCovered`). If an ancestor clips the centre away, the middle
 *    of the visible part is tested instead.
 *  - a label whose associated control is visible, meets the 24 CSS px floor,
 *    and is neither off-screen nor covered at its centre point (#2382); a
 *    control below the fold counts as visible
 *
 * An associated label within 8 CSS px can enlarge a checkbox or radio target,
 * or a `button` with the role checkbox, radio or switch,
 * when hit testing finds a contiguous square that activates that control.
 * Hit testing cannot see below the fold; there the square counts by geometry
 * alone (#2464), for labels and for pseudo hit areas alike. An overlay or an
 * interactive descendant that takes the click goes unseen there; a host that
 * clips its overflow still cuts its pseudo boxes.
 *
 * The covered/off-screen/1×1 trio excludes only `select`/`input` targets
 * themselves (for a label it decides whether its control is the target) on
 * purpose: it
 * is the native-control-behind-a-custom-trigger idiom, and applying a
 * hit-testing exclusion to every target would silently drop real violations
 * that merely sit under a decorative overlay.
 *
 * `off-screen` deliberately means left/above/right-of the viewport, NOT below
 * it: on any page taller than the viewport, "fully outside the viewport" would
 * exclude every below-the-fold target — normal scroll content, not a hiding
 * pattern.
 *
 * The thresholds 24/44, the depth 5, the length 160 and the cap 200 are inlined
 * because a page script cannot import; they MUST equal
 * {@link TARGET_SIZE_FLOOR_PX}, {@link TARGET_SIZE_TARGET_PX},
 * {@link SELECTOR_MAX_DEPTH}, {@link SELECTOR_MAX_LENGTH} and
 * {@link TARGET_SIZE_MAX_ENTRIES} (pinned by the measures test suite).
 * @type {string}
 */
export const TARGET_SIZE_EVAL = `(() => {
  const FLOOR = 24;            // must equal TARGET_SIZE_FLOOR_PX
  const TARGET = 44;           // must equal TARGET_SIZE_TARGET_PX
  const MAX_ENTRIES = 200;     // must equal TARGET_SIZE_MAX_ENTRIES
  // BV-004: after 1000 undersized targets, skip further exemption checks and
  // retain their findings. Revisit if skipped checks produce false positives on real routes.
  const MAX_CANDIDATES = 1000;
  // BV-004: hit tests of all square searches on the page, room for about 115
  // free 44 px searches in view; a covered label costs up to its whole area.
  // Later targets keep their findings and the budget flag is set. Revisit if a
  // real page exhausts it.
  const MAX_HITS = 300000;
  const MAX_DEPTH = 5;         // must equal SELECTOR_MAX_DEPTH
  const MAX_SELECTOR = 160;    // must equal SELECTOR_MAX_LENGTH
  // BV-004: consider labels within 8 CSS px. Revisit if a verified control
  // depends on a more distant associated label.
  const MAX_LABEL_GAP = 8;
  const SELECTOR = ${JSON.stringify(INTERACTIVE_TARGET_SELECTOR)};

  const classify = (w, h) => {
    if (!isFinite(w) || !isFinite(h)) return null;
    if (w < FLOOR || h < FLOOR) return 'floor';
    if (w < TARGET || h < TARGET) return 'target';
    return null;
  };

  const cssPath = (el) => {
    const parts = [];
    let node = el;
    for (let depth = 0; node && node.nodeType === 1 && depth < MAX_DEPTH; depth++) {
      const tag = node.tagName.toLowerCase();
      if (node.id && /^[A-Za-z][A-Za-z0-9_-]*$/.test(node.id)) {
        parts.unshift('#' + node.id);
        break;
      }
      let index = 1;
      let sib = node.previousElementSibling;
      while (sib) {
        if (sib.tagName === node.tagName) index++;
        sib = sib.previousElementSibling;
      }
      parts.unshift(tag + ':nth-of-type(' + index + ')');
      node = node.parentElement;
    }
    const path = parts.join(' > ');
    return path.length > MAX_SELECTOR ? path.slice(-MAX_SELECTOR) : path;
  };

  const hiddenByAncestor = (el) => {
    let node = el;
    while (node && node.nodeType === 1) {
      if (node.getAttribute('aria-hidden') === 'true') return true;
      if (node.hasAttribute('inert')) return true;
      const cs = getComputedStyle(node);
      if (cs.display === 'none' || cs.visibility === 'hidden') return true;
      if (parseFloat(cs.opacity) === 0) return true;
      node = node.parentElement;
    }
    return false;
  };

  const isHiddenTarget = (el, rect) => {
    if (rect.width <= 0 || rect.height <= 0 || hiddenByAncestor(el)) return true;
    // BV-004: measure the current state without focusing. A skip link that is
    // also undersized on focus goes unreported in its resting state. Revisit
    // if a run finds a visible, focused skip link below the 24 CSS px floor.
    if (rect.width > 1 && rect.height > 1) return false;
    const { clip = 'auto', clipPath = 'none', overflow } = getComputedStyle(el);
    return clip !== 'auto' || clipPath !== 'none' || overflow === 'hidden';
  };

  // A clipped centre moves to the middle of the part that ancestors leave
  // visible. If at most 1 px is left, the centre stays and the hit test fails.
  const isOffscreenOrCovered = (el, rect, visible) => {
    if (rect.right <= 0 || rect.bottom <= 0 || rect.left >= innerWidth) return true;
    const shown = Math.min(visible.right - visible.left, visible.bottom - visible.top) > 1;
    const probe = (centre, from, to) => shown && (centre < from || centre >= to) ? (from + to) / 2 : centre;
    const y = probe(rect.top + rect.height / 2, visible.top, visible.bottom);
    // At and below the bottom edge, the control is scroll content.
    // BV-004: elementFromPoint only answers inside the viewport, so the
    // covered check applies there alone. A native select hidden under a
    // custom trigger (> 1 px, not opacity 0) is skipped in view but reports
    // floor below the fold (#2386). Select2, Radix/Headless (1 px + clip)
    // and bootstrap-select (opacity 0) are excluded earlier. Revisit when a
    // run reports floor on such a select below the fold.
    if (y >= innerHeight) return false;
    const x = probe(rect.left + rect.width / 2, visible.left, visible.right);
    if (x < 0 || x >= innerWidth || y < 0) return true;
    const hit = document.elementFromPoint(x, y);
    if (!hit) return true;
    return !(hit === el || el.contains(hit));
  };

  const px = (value) => value?.endsWith('px') ? parseFloat(value) : NaN;

  // clientWidth is a layout size, a target's rect is what the page paints.
  // BV-004: differences below 1 px count as rounding. A rotated or skewed chain
  // yields null and keeps the layout size, because its bounding box says
  // nothing about the clip. Revisit if a run reports a wrong size inside such a box.
  const paintedScale = (node, box) => {
    const ratio = (painted, layout) => Math.abs(painted - layout) >= 1 ? painted / layout : 1;
    const scale = { x: ratio(box.width, node.offsetWidth), y: ratio(box.height, node.offsetHeight) };
    if (scale.x === 1 && scale.y === 1) return scale;
    for (let el = node; el; el = el.parentElement) {
      const { transform = 'none', rotate = 'none' } = getComputedStyle(el);
      if (rotate !== 'none' || (transform !== 'none' && !/^matrix\\([^,]+, 0, 0, /.test(transform))) return null;
    }
    return scale;
  };

  // BV-004: cap by padding-box size only. Partial carousel slides keep
  // their size; collapsed and screen-reader boxes (<= 1 px) impose no cap.
  // A 16 px collapsed sidebar does: it looks like any other small box that
  // cuts a target.
  const clipExtent = (overflow, size) =>
    (overflow === 'hidden' || overflow === 'clip') && size > 1 ? size : Infinity;
  // A collapsed accordion can keep its padding. With no content size left and
  // the target wholly outside, that strip is not the target's size.
  const collapsedAway = (size, padStart, padEnd, outside) => outside && size - px(padStart) - px(padEnd) <= 1;
  // width/height cap the target's size; visible is what the clips leave of rect.
  const clipLimits = (el, rect, clipCounts) => {
    let width = Infinity;
    let height = Infinity;
    const visible = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
    let position = getComputedStyle(el).position;
    for (let node = el.parentElement; node; node = node.parentElement) {
      if (node.tagName === 'BODY' || node.tagName === 'HTML') break;
      const cs = getComputedStyle(node);
      // BV-004: only transforms model non-positioned containing blocks.
      // A fixed box escapes all ancestors up to the nearest transform.
      const transformed = cs.transform && cs.transform !== 'none';
      if (!transformed && (position === 'fixed' ||
          (position === 'absolute' && cs.position === 'static'))) continue;
      let x = clipExtent(cs.overflowX, node.clientWidth);
      let y = clipExtent(cs.overflowY, node.clientHeight);
      const box = Math.min(x, y) < Infinity ? node.getBoundingClientRect() : null;
      const scale = box && paintedScale(node, box);
      if (scale) {
        // 24 / 47 * 47 is just below 24: rounding keeps such a clip off the floor.
        x = Math.round(x * scale.x * 1000) / 1000;
        y = Math.round(y * scale.y * 1000) / 1000;
        const left = box.left + node.clientLeft * scale.x;
        const top = box.top + node.clientTop * scale.y;
        if (x < Infinity) {
          visible.left = Math.max(visible.left, left);
          visible.right = Math.min(visible.right, left + x);
          if (collapsedAway(node.clientWidth, cs.paddingLeft, cs.paddingRight, rect.left >= left + x || rect.right <= left)) x = Infinity;
        }
        if (y < Infinity) {
          visible.top = Math.max(visible.top, top);
          visible.bottom = Math.min(visible.bottom, top + y);
          if (collapsedAway(node.clientHeight, cs.paddingTop, cs.paddingBottom, rect.top >= top + y || rect.bottom <= top)) y = Infinity;
        }
      }
      width = Math.min(width, x);
      height = Math.min(height, y);
      if (clipCounts && Math.min(x, y) < TARGET) {
        const clip = clipCounts.get(node) ?? { count: 0, limit: Math.min(x, y) };
        clip.count++;
        clipCounts.set(node, clip);
      }
      position = cs.position;
    }
    return { width, height, visible };
  };

  const cappedBox = (rect, limits) => {
    const width = Math.min(rect.width, limits.width);
    const height = Math.min(rect.height, limits.height);
    if (width === rect.width && height === rect.height) return rect;
    // BV-004: anchor label unions at the original origin; the visible
    // fragment may start elsewhere when clipped on the left or top.
    const { left, top } = rect;
    return { left, top, width, height, right: left + width, bottom: top + height };
  };

  const inlineDisplay = (display) => display === 'inline' || display === 'contents';

  const isInlineLink = (el, rect) => {
    if (getComputedStyle(el).display !== 'inline' ||
        el.closest('nav, menu, [role~=navigation], [role~=menu], [role~=menubar], [role~=tablist]')) return false;
    let block = el.parentElement;
    while (block && inlineDisplay(getComputedStyle(block).display)) block = block.parentElement;
    if (!block?.matches('p, li, td, dd')) {
      if (!block?.matches('div')) return false;
      // BV-004: only div wrappers inside list items or cells imply prose.
      let parent = block.parentElement;
      while (parent?.matches('div')) parent = parent.parentElement;
      if (!parent?.matches('li, td, dd')) return false;
    }
    const lineHeight = parseFloat(getComputedStyle(block).lineHeight);
    if (Number.isFinite(lineHeight) && rect.height > lineHeight) return false;

    const range = document.createRange();
    const besideLink = (box) => {
      const midY = box.top + box.height / 2;
      return box.width > 0 && box.height > 0 && midY >= rect.top && midY < rect.bottom &&
        (Number.isFinite(lineHeight) || rect.height <= box.height) &&
        (box.right <= rect.left || box.left >= rect.right);
    };
    const hasProse = (parent) => Array.from(parent.childNodes).some((node) => {
      if (node.nodeType === 3) {
        // Range each word: punctuation on the link's line cannot borrow a
        // letter from another line of the same wrapped text node.
        for (const word of node.textContent.matchAll(/\\p{L}+/gu)) {
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          if (Array.from(range.getClientRects()).some(besideLink)) return true;
        }
        return false;
      }
      if (node.nodeType !== 1 || node === el || node.matches(SELECTOR)) return false;
      const style = getComputedStyle(node);
      return inlineDisplay(style.display) && !hiddenByAncestor(node) && hasProse(node);
    });
    return hasProse(block);
  };

  // Stop at an intervening interactive descendant: activating it need not
  // activate the enclosing label or button.
  const hitOwner = (x, y, owners) => {
    for (let hit = document.elementFromPoint(x, y); hit; hit = hit.parentElement) {
      if (owners.includes(hit)) return true;
      if (hit.matches?.(SELECTOR)) return false;
    }
    return false;
  };

  // Left, above and right of the viewport count as hidden; below the bottom
  // edge is scroll content (as for labels and selects, #2382/#2386), so the
  // bounds do not stop at innerHeight (#2464).
  const visibleBounds = (boxes) => ({
    left: Math.max(0, Math.min(...boxes.map(b => b.left))),
    top: Math.max(0, Math.min(...boxes.map(b => b.top))),
    right: Math.min(innerWidth, Math.max(...boxes.map(b => b.right))),
    bottom: Math.max(...boxes.map(b => b.bottom)),
  });

  let hits = 0;
  // Answers the larger of the known size and the square found, up to the limit.
  const reachableSquare = (boxes, owners, { left, top, right, bottom }, limit, known = 0) => {
    const width = Math.floor(right - left);
    const height = Math.floor(bottom - top);
    const most = Math.min(limit, width, height);
    let best = known;
    if (!(most > best)) return best;
    // Each cell stores the largest solid square ending there. Stop once
    // no larger one is possible. Lines run across the short side, so a free wide
    // label costs about 44 short lines. One hit per CSS pixel can miss subpixel
    // occlusion. Revisit the pitch if a browser fixture demonstrates that case.
    const wide = width > height;
    const line = new Uint8Array(Math.min(width, height) + 1);
    for (let n = 0; n < Math.max(width, height); n++) {
      let diagonal = 0;
      for (let i = 1; i < line.length; i++) {
        const x = left + (wide ? n : i - 1);
        const y = top + (wide ? i - 1 : n);
        // BV-004: elementFromPoint only answers inside the viewport, so a cell
        // at or below the bottom edge counts by geometry alone (#2464). Below the
        // fold, a label or pseudo box under an overlay, or one whose click an
        // interactive descendant takes, is therefore still credited (overflow
        // clipping is checked geometrically in pseudoSquareSize). Revisit when
        // a run misses a covered target below the fold.
        const inView = y + 0.5 < innerHeight;
        if (inView && hits >= MAX_HITS) return best;
        const before = line[i];
        const inside = boxes.some(b => x >= b.left && x + 1 <= b.right && y >= b.top && y + 1 <= b.bottom);
        line[i] = inside && (!inView || (hits++, hitOwner(x + 0.5, y + 0.5, owners))) ? 1 + Math.min(diagonal, before, line[i - 1]) : 0;
        diagonal = before;
        best = Math.max(best, line[i]);
        if (best === most) return best;
      }
    }
    return best;
  };

  const labeledSize = (el, rect, ownBox, clipCounts) => {
    if (Math.min(ownBox.width, ownBox.height) >= TARGET) return ownBox;
    const boxes = [ownBox];
    const owners = [el];
    for (const label of el.labels) {
      const box = label.getBoundingClientRect();
      const gapX = Math.max(0, rect.left - box.right, box.left - rect.right);
      const gapY = Math.max(0, rect.top - box.bottom, box.top - rect.bottom);
      if (!box.width || !box.height || Math.hypot(gapX, gapY) > MAX_LABEL_GAP ||
          hiddenByAncestor(label) || getComputedStyle(label).pointerEvents === 'none') continue;
      boxes.push(cappedBox(box, clipLimits(label, box, clipCounts)));
      owners.push(label);
    }
    if (boxes.length === 1) return ownBox;
    // Adjacent boxes cannot jointly exceed a clip shared by every owner.
    let limit = TARGET;
    for (const clip of clipCounts.values()) {
      if (clip.count === owners.length) limit = Math.min(limit, clip.limit);
    }
    // Each label first on its own pixel grid: on the grid of the union, a
    // 44 px label half a pixel off holds only 43 whole cells.
    const own = Math.min(ownBox.width, ownBox.height);
    const best = [...boxes.slice(1).map(box => [box]), boxes]
      .reduce((known, group) => reachableSquare(group, owners, visibleBounds(group), limit, known), own);
    return best > own ? { width: best, height: best } : ownBox;
  };

  // Resolve a positioned pseudo's border box relative to the host padding box.
  // Unknown offsets/sizes (including transforms) cannot justify an exemption;
  // revisit if a verified hit area needs a different containing block.
  const pseudoAxis = (start, end, before, after, extent) => {
    if (!Number.isFinite(extent)) extent = end - start - before - after;
    const origin = Number.isFinite(before) ? start + before : end - after - extent;
    return [origin, origin + extent];
  };
  /**
   * A reachable 24 px square near the target centre sets exempt.hit_area.
   * The 44 px check searches the union of host and pseudo boxes around the target's
   * centre, cut at the left, top and right viewport edges and, if the host clips, at
   * its padding box.
   * If only the 24 px check passes, target-size-target remains a finding.
   * Below the needed size there is nothing to gain, and no hit test runs.
   */
  const pseudoSquareSize = (el, rect, needed, limits) => {
    if (Math.min(limits.width, limits.height) < needed) return 0;
    const host = getComputedStyle(el);
    if (!['relative', 'absolute', 'fixed', 'sticky'].includes(host.position)) return 0;
    const boxes = [rect];
    const padLeft = rect.left + px(host.borderLeftWidth);
    const padRight = rect.right - px(host.borderRightWidth);
    const padTop = rect.top + px(host.borderTopWidth);
    const padBottom = rect.bottom - px(host.borderBottomWidth);
    // A host that clips its overflow cuts the pseudo at its padding box. This
    // is geometry, so it also holds below the fold, where no hit test runs (#2464).
    const clips = (axis) => (axis || host.overflow || 'visible') !== 'visible';
    const clipX = clips(host.overflowX);
    const clipY = clips(host.overflowY);
    for (const name of ['::before', '::after']) {
      const ps = getComputedStyle(el, name);
      if (!ps.content || ps.content === 'none' || ps.content === 'normal' ||
          ps.position !== 'absolute' || ps.display === 'none' || ps.visibility === 'hidden' ||
          ps.pointerEvents === 'none' || ps.transform !== 'none') continue;
      const extra = (a, b, c, d) => ps.boxSizing === 'border-box' ? 0 :
        px(ps[a]) + px(ps[b]) + px(ps[c]) + px(ps[d]);
      let [left, right] = pseudoAxis(padLeft, padRight,
        px(ps.left) + px(ps.marginLeft), px(ps.right) + px(ps.marginRight),
        px(ps.width) + extra('paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'));
      let [top, bottom] = pseudoAxis(padTop, padBottom,
        px(ps.top) + px(ps.marginTop), px(ps.bottom) + px(ps.marginBottom),
        px(ps.height) + extra('paddingTop', 'paddingBottom', 'borderTopWidth', 'borderBottomWidth'));
      if (clipX) { left = Math.max(left, padLeft); right = Math.min(right, padRight); }
      if (clipY) { top = Math.max(top, padTop); bottom = Math.min(bottom, padBottom); }
      if (right > left && bottom > top) boxes.push({ left, top, right, bottom });
    }
    if (boxes.length === 1) return 0;
    const bounds = visibleBounds(boxes);
    const extent = Math.min(limits.width, limits.height, bounds.right - bounds.left, bounds.bottom - bounds.top);
    if (extent < needed) return 0;
    // Test the 24 px square nearest the target's centre. A remote patch beyond
    // an overlay cannot rescue a split square around the intended click point.
    const left = Math.max(bounds.left, Math.min(rect.left + (rect.width - FLOOR) / 2, bounds.right - FLOOR));
    const top = Math.max(bounds.top, Math.min(rect.top + (rect.height - FLOOR) / 2, bounds.bottom - FLOOR));
    const square = { left, top, right: left + FLOOR, bottom: top + FLOOR };
    if (reachableSquare(boxes, [el], square, FLOOR) < FLOOR) return 0;
    if (extent < TARGET) return FLOOR;
    // Within 44 px of the centre every such square contains the centre, so a
    // detached box (a tooltip) cannot vouch for the target.
    const midX = rect.left + rect.width / 2;
    const midY = rect.top + rect.height / 2;
    const near = {
      left: Math.max(bounds.left, midX - TARGET), top: Math.max(bounds.top, midY - TARGET),
      right: Math.min(bounds.right, midX + TARGET), bottom: Math.min(bounds.bottom, midY + TARGET),
    };
    return reachableSquare(boxes, [el], near, TARGET) === TARGET ? TARGET : FLOOR;
  };

  const els = document.querySelectorAll(SELECTOR);
  const targets = [];
  let nonExempt = 0;
  let candidates = 0;
  let scanned = 0;
  let truncated = false;

  for (let index = 0; index < els.length; index++) {
    const el = els[index];
    const rect = el.getBoundingClientRect();
    if (isHiddenTarget(el, rect)) continue;

    const tag = el.tagName.toLowerCase();
    if (tag === 'label' && el.control) {
      const control = el.control;
      const controlRect = control.getBoundingClientRect();
      const controlLimits = clipLimits(control, controlRect);
      const controlBox = cappedBox(controlRect, controlLimits);
      if (classify(controlBox.width, controlBox.height) !== 'floor' &&
          !isHiddenTarget(control, controlRect) && !isOffscreenOrCovered(control, controlRect, controlLimits.visible)) continue;
    }
    if ((tag === 'select' || tag === 'input') &&
        (rect.width <= 1 || rect.height <= 1 || isOffscreenOrCovered(el, rect, clipLimits(el, rect).visible))) continue;

    scanned++;
    // Classify on the RAW float and round only for reporting: rounding first
    // promotes a 23.6 x 23.6 px box to 24 x 24 and reclassifies a 'floor'
    // violation as 'target' (or as compliant at 43.6).
    const choice = tag === 'input' ? el.type : tag === 'button' ? el.getAttribute('role') : '';
    const clipCounts = ['checkbox', 'radio', 'switch'].includes(choice) && el.labels?.length ? new Map() : null;
    const limits = clipLimits(el, rect, clipCounts);
    const ownBox = cappedBox(rect, limits);
    const size = clipCounts ? labeledSize(el, rect, ownBox, clipCounts) : ownBox;
    let verdict = classify(size.width, size.height);
    const width = Math.round(size.width);
    const height = Math.round(size.height);
    if (verdict === null) continue;
    candidates++;
    const checkExemptions = candidates <= MAX_CANDIDATES;
    const inline = checkExemptions && tag === 'a' && isInlineLink(el, rect);
    // The hit area counts only if it lifts the verdict: 24 px for floor, 44 px for target.
    const needed = verdict === 'floor' ? FLOOR : TARGET;
    const pseudoSize = checkExemptions && !inline ? pseudoSquareSize(el, rect, needed, limits) : 0;
    const hitArea = pseudoSize >= needed;
    if (inline) verdict = null;
    else if (hitArea) verdict = classify(pseudoSize, pseudoSize);
    else {
      if (nonExempt >= MAX_ENTRIES) { truncated = true; break; }
      nonExempt++;
    }
    targets.push({
      selector: cssPath(el),
      tag: tag,
      width: width,
      height: height,
      class: typeof el.className === 'string' ? el.className : '',
      verdict,
      exempt: { inline, hit_area: hitArea },
    });
  }

  return { targets, scanned, truncated, exempt_budget_exhausted: candidates > MAX_CANDIDATES || hits >= MAX_HITS };
})()`;

/**
 * Page-side device width. On an emulated device a too-wide page
 * grows `window.innerWidth` along with `scrollWidth` (#2588, measured
 * 2026-12-25, agent-browser 0.43.0, `iPhone 15`: 508/508, `clientWidth` 393).
 * Media queries keep the real width, so an `innerWidth` they do not confirm is
 * replaced by `clientWidth`. A confirmed one stays: unlike `clientWidth` it
 * counts a visible scrollbar, and it is not `html`'s own box in quirks mode.
 */
const VIEWPORT_WIDTH_SOURCE = "(matchMedia('(min-width: ' + window.innerWidth + 'px)').matches ? window.innerWidth : document.documentElement.clientWidth)";

/**
 * Page-side horizontal-overflow measurement. Feed the result to
 * {@link hasHorizontalOverflow}.
 *
 * In standards mode `viewportWidth` excludes the vertical scrollbar. Quirks
 * mode keeps the device width because `clientWidth` measures html's own box.
 * Raw `innerWidth` can also grow on an emulated device (#2588).
 *
 * `bodyScrollWidth` is reported alongside the documentElement value purely as
 * diagnostic context for the operator (it localises the overflow to the body
 * subtree).
 *
 * `contentRight` (#2353) is the fractional right edge, in document
 * coordinates, of the widest element box that can widen the page: `body`'s own
 * box plus an iterative walk (no recursion, so a deep DOM cannot overflow the
 * stack) over its subtree that skips `position: fixed` subtrees (they scroll
 * with the viewport, not the document) and does not descend below a box whose
 * `overflow-x` clips (its own box still counts). It is `null` when the page
 * does not overflow at all (`scrollWidth <= viewportWidth`), so a fitting page
 * pays for no walk, and `null` when the walk throws — the verdict then falls
 * back to the integer pair, so a clear overflow still reports. Text ink is not
 * an element box and is not seen.
 * @type {string}
 */
export const OVERFLOW_EVAL = `(() => {
  const scrollWidth = document.documentElement.scrollWidth;
  const viewportWidth = document.compatMode === 'CSS1Compat'
    ? document.documentElement.clientWidth : ${VIEWPORT_WIDTH_SOURCE};
  let contentRight = null;
  if (document.body && scrollWidth > viewportWidth) {
    try {
      const own = (el) => {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) contentRight = Math.max(contentRight, rect.right + window.scrollX);
      };
      contentRight = 0;
      own(document.body);
      const stack = [...document.body.children];
      while (stack.length > 0) {
        const el = stack.pop();
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.position === 'fixed') continue;
        own(el);
        if (cs.overflowX !== 'visible') continue;
        for (const child of el.children) stack.push(child);
      }
    } catch {
      contentRight = null;
    }
  }
  return {
    scrollWidth,
    innerWidth: window.innerWidth,
    viewportWidth,
    bodyScrollWidth: document.body ? document.body.scrollWidth : null,
    contentRight,
  };
})()`;

/**
 * Page-side verification after applying the viewport (PRD § 2 S2).
 * A width that differs from the expectation is recorded as `device-mismatch`.
 * A too-wide page still yields the device width, so it is measured, not skipped.
 * @type {string}
 */
export const VIEWPORT_WIDTH_EVAL = VIEWPORT_WIDTH_SOURCE;

/**
 * Decide whether a page overflows horizontally.
 *
 * Three zones of the integer pair:
 * - `scrollWidth <= viewportWidth` — fits, no finding.
 * - `scrollWidth > viewportWidth + OVERFLOW_TOLERANCE_PX` — overflows, finding.
 * - the band between (`scrollWidth === viewportWidth + 1` for integer values) —
 *   an integer `scrollWidth` cannot tell a whole-pixel overflow (321/320, #2353)
 *   from a sub-pixel extent rounded up. The fractional `contentRight` decides:
 *   the tolerance is granted only when it PROVES the excess is below
 *   `OVERFLOW_TOLERANCE_PX` (`viewportWidth < contentRight < viewportWidth + 1`);
 *   any other finite value (including one ≤ `viewportWidth`, where the walk did
 *   not find the overflowing box) reports. A missing or non-finite
 *   `contentRight` (recordings made before #2353) keeps the old verdict: no
 *   finding inside the band.
 *
 * A recording without `viewportWidth` (made before #2588) is judged against
 * `innerWidth`, as it was then.
 *
 * @param {{scrollWidth?: number, innerWidth?: number, viewportWidth?: number, contentRight?: number|null}} m -
 *   {@link OVERFLOW_EVAL} result.
 * @returns {boolean} `false` when `scrollWidth` or the viewport width is non-finite —
 *   an unmeasured page is not a violating page.
 */
export function hasHorizontalOverflow({ scrollWidth, innerWidth, viewportWidth = innerWidth, contentRight } = {}) {
  if (!Number.isFinite(scrollWidth) || !Number.isFinite(viewportWidth)) return false;
  if (scrollWidth <= viewportWidth) return false;
  if (scrollWidth > viewportWidth + OVERFLOW_TOLERANCE_PX) return true;
  if (!Number.isFinite(contentRight)) return false;
  const subPixelExcess = contentRight > viewportWidth && contentRight < viewportWidth + OVERFLOW_TOLERANCE_PX;
  return !subPixelExcess;
}

/**
 * Test a page title against a manifest `title-pattern`.
 *
 * @param {string} title - the measured `document.title`, read by
 *   `collect.mjs` via `agent-browser get title --json`.
 * @param {string} [pattern] - a regex SOURCE string from the manifest (no
 *   delimiters, no flags), compiled with `new RegExp(pattern)`.
 * @returns {{ok: true, matched: boolean} | {ok: false, reason: 'invalid-pattern'}}
 *   An absent or empty pattern yields `{ok: true, matched: true}`: a route
 *   without `title-pattern` declares no expectation, so it can never produce a
 *   `title-mismatch` finding. An uncompilable pattern yields
 *   `{ok: false, reason: 'invalid-pattern'}` — a manifest defect the caller
 *   must surface as such, never as a title violation of the page.
 */
export function titleMatches(title, pattern) {
  if (pattern === undefined || pattern === null || pattern === '') {
    return { ok: true, matched: true };
  }
  let re;
  try {
    re = new RegExp(pattern);
  } catch {
    return { ok: false, reason: 'invalid-pattern' };
  }
  return { ok: true, matched: re.test(typeof title === 'string' ? title : '') };
}

/**
 * Parse the stdout of `agent-browser eval`.
 *
 * Tolerant by design: the value is JSON, but it arrives pretty-printed over
 * several lines and may be double-encoded when the page itself returned a JSON
 * string. Both are handled; anything else returns the raw text so the caller can
 * record the failure instead of crashing a whole route.
 *
 * @param {string} stdout - raw process stdout.
 * @returns {{ok: true, value: unknown} | {ok: false, raw: string}}
 */
export function parseEvalOutput(stdout) {
  const raw = typeof stdout === 'string' ? stdout : '';
  const text = raw.trim();
  if (text === '') return { ok: false, raw };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, raw };
  }
  // Double-encoded case: the page returned a JSON *string*, so one parse yields
  // a string that is itself JSON. Only retry when it plausibly is.
  if (typeof value === 'string') {
    const inner = value.trim();
    if (inner.startsWith('{') || inner.startsWith('[')) {
      try {
        return { ok: true, value: JSON.parse(inner) };
      } catch {
        return { ok: true, value };
      }
    }
  }
  return { ok: true, value };
}

// BV-004: CSS selectors only. Add role and accessible name when a page lacks stable selectors.
export function primaryActionEval(selectors) {
  return `Promise.all(${JSON.stringify(selectors)}.map(selector => new Promise(resolve => {
    const missing = { selector, found: false, ratio: null, cut: null, covered: null };
    function visible(element) {
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden' ||
            style.visibility === 'collapse' || Number(style.opacity) === 0) return false;
      }
      // Only its own box: a parent of height 0 can hold a visible positioned child.
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    }
    let element;
    try {
      element = Array.from(document.querySelectorAll(selector)).find(visible);
    } catch {
      return resolve(missing);
    }
    if (!element) return resolve(missing);
    const observer = new IntersectionObserver(([entry]) => {
      const box = entry.boundingClientRect;
      // A fully offscreen target can have an empty intersection at (0, 0).
      // Use the viewport edges in that case to avoid reporting a second cut.
      const root = entry.rootBounds;
      const outside = root && (box.right <= root.left || box.left >= root.right ||
        box.bottom <= root.top || box.top >= root.bottom);
      const rect = outside ? root : entry.intersectionRect;
      const cut = {
        top: Math.min(box.height, Math.max(0, rect.top - box.top)),
        right: Math.min(box.width, Math.max(0, box.right - rect.right)),
        bottom: Math.min(box.height, Math.max(0, box.bottom - rect.bottom)),
        left: Math.min(box.width, Math.max(0, rect.left - box.left))
      };
      let covered = false;
      if (getComputedStyle(element).pointerEvents === 'none') {
        covered = null; // the hit test never returns such an element: not measurable
      } else if (!outside && rect.width && rect.height) {
        const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        covered = !element.contains(hit) && !Array.from(element.labels || []).some(label => label.contains(hit));
      }
      clearTimeout(timer);
      observer.disconnect();
      resolve({ selector, found: true, ratio: entry.intersectionRatio, cut, covered });
    });
    const timer = setTimeout(() => {
      observer.disconnect();
      resolve(missing);
    }, 2000);
    observer.observe(element);
  })))`;
}
