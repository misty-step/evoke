import { createRequire } from 'node:module';

const bannedCopy = ['knowledge compounds.', 'like a misty step', 'supercharge', 'revolutionize', 'unlock the power'];
const mistyCopy = ['$7,500', '14-day'];
const staffNav = ['Admin Org Agent', "Jake's Field", 'Upkeep'];
export const laws = [
  'No tracked uppercase eyebrow micro-labels (text-transform: uppercase, ≤13.5px) above headings.',
  'No fake newspaper or broadsheet multi-column hairline rule grids, column-rule, or Vol./Issue mastheads.',
  `Ban these copy tropes: ${bannedCopy.join(' / ')}.`,
  `On Misty Step, omit ${mistyCopy.join(' and ')}. In public Starving Plumbers navigation, omit ${staffNav.join(' / ')}.`,
  'Use 2–3 word CTAs and one crisp hero promise.',
];

const require = createRequire(import.meta.url);
const normalize = (text) => text.replace(/\s+/gu, ' ').replace(/[’‘]/g, "'").trim().toLowerCase();

export function checkHtmlAgainstContext(html, { domain = '' } = {}) {
  const { load } = require('cheerio');
  const css = require('postcss');
  const $ = load(html);
  const violations = new Set();
  const styles = new Map();
  function apply(element, declarations) {
    const properties = styles.get(element) ?? {};
    for (const decl of declarations) {
      if (decl.type !== 'decl') continue;
      const name = decl.prop.toLowerCase();
      properties[name] = decl.value.trim().toLowerCase();
      if (/^column-rule(?:-style|-width)?$/.test(name) && !/\b(?:none|hidden|0px)\b|^0$/.test(properties[name])) {
        violations.add('Broadsheet column-rule grid');
      }
    }
    styles.set(element, properties);
  }
  $('style').each((_, node) => {
    let sheet;
    try { sheet = css.parse($(node).text()); } catch { return; }
    sheet.walkRules((rule) => {
      try { $(rule.selector).each((_, el) => apply(el, rule.nodes)); } catch { /* unsupported pseudo selector */ }
    });
  });
  $('[style]').each((_, el) => {
    try { apply(el, css.parse($(el).attr('style')).nodes); } catch { /* malformed inline declaration */ }
  });
  for (const [el, props] of styles) {
    const columns = parseInt(props['column-count'] ?? props.columns, 10) > 1 ||
      (props.display === 'grid' && /repeat\(\s*[2-9]|\S+\s+\S+/.test(props['grid-template-columns'] ?? ''));
    if (!columns) continue;
    const ruled = $(el).children().toArray().filter((child) =>
      Object.entries(styles.get(child) ?? {}).some(([key, value]) =>
        /^border(?:-(?:left|right|inline(?:-start|-end)?))?$/.test(key) && /\b(?:1px|thin)\s+solid|solid\s+(?:1px|thin)\b/.test(value)));
    if (ruled.length >= 2) violations.add('Multi-column hairline rule grid');
  }
  $('script,style,template,[hidden]').remove();
  $('h1,h2,h3,h4,h5,h6').each((_, heading) => {
    const label = $(heading).prev();
    if (!label.text().trim()) return;
    for (const el of [label[0], ...label.find('*')]) {
      const props = {};
      for (const ancestor of [...$(el).parents()].reverse().concat(el)) Object.assign(props, styles.get(ancestor));
      const size = /^(\d*\.?\d+)(px|rem|em)$/.exec(props['font-size']);
      const px = size && Number(size[1]) * (size[2] === 'px' ? 1 : 16);
      const text = $(el).text().trim();
      const uppercase = props['text-transform'] === 'uppercase' || (/[A-Z]/.test(text) && text === text.toUpperCase());
      if (uppercase && px > 0 && px <= 13.5 && parseFloat(props['letter-spacing']) > 0) {
        violations.add('Tracked uppercase eyebrow above a heading');
      }
    }
  });
  function visible(el) {
    const copy = el.clone();
    copy.find('br').replaceWith(' ');
    return normalize(copy.text());
  }
  $('[data-cta],.cta,button[type=submit],main button').each((_, el) => {
    if (visible($(el)).split(' ').length > 3) violations.add('CTA exceeds three words');
  });
  const text = visible($('body'));
  if (/\bvol(?:ume)?\.?\s*(?:\d+|[ivxlcdm]+)\b.{0,60}\bissue\b/i.test(text)) violations.add('Vol./Issue newspaper masthead');
  const site = normalize(domain || $('link[rel=canonical]').attr('href') || $('meta[property="og:site_name"]').attr('content') || $('title').text())
    .replace(/[^a-z]/g, '');
  for (const phrase of [...bannedCopy, ...(site.includes('mistystep') ? mistyCopy : [])]) {
    if (text.includes(normalize(phrase))) violations.add(`Banned copy: ${phrase}`);
  }
  if (site.includes('starvingplumbers')) {
    $('nav,[role=navigation],header').each((_, nav) => {
      for (const phrase of staffNav) {
        if (visible($(nav)).includes(normalize(phrase))) violations.add(`Staff navigation: ${phrase}`);
      }
    });
  }
  return { ok: violations.size === 0, violations: [...violations].sort() };
}
