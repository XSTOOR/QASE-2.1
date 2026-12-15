/**
 * What the AI visual reviews must not report: the page's design, and what a
 * screenshot or a moment in an animation makes look wrong. Shared by every
 * prompt that asks a vision model for UI defects, so they all draw the same line.
 */
export const NOT_DEFECTS = `These are DESIGN, not defects. Never report them:
- A fixed, sticky or floating header, navigation bar, toolbar, chat button, cookie or promo bar drawn over content that has scrolled underneath it. Screenshots can be taken part-way down a page, so content passing under a fixed header is normal. Only report a header covering content when the page is at its very top and the covered content can never be scrolled into view.
- Translucent, frosted-glass or dimmed panels, menus, drawers and overlays that let the page show through faintly behind them, as long as their own text and controls are readable.
- Decorative overlaps: text placed on images, gradients, shapes or patterns on purpose; overlapping cards, stacked or tilted elements, badges overlapping a corner, giant display type, outlined or ghost text, watermarks, marquees and tickers.
- Layout and style choices: spacing, alignment, asymmetry, colour, font, size, density, how many columns, which elements a mobile layout hides, a menu that becomes a hamburger, content that is cropped on purpose (carousels, peeking cards, horizontally scrolling rows with a visible scroll affordance).
- Error, 404 and maintenance pages: their wording is content, not a UI defect.
- Anything you would only call "awkward", "could be better", "not optimized", "cluttered" or "inconsistent": that is an opinion.
Report a defect only when you can name the element and say what a visitor cannot read or use because of it.`;

/** Words an AI visual finding uses when it claims that elements overlap or cover each other. */
export const OVERLAP_CLAIM = /\b(overlap\w*|overlaid|cover(s|ed|ing)?|obscur\w*|hidden (behind|under)|behind (the|a|an)\b|sits? (on|over|behind)|collid\w*|on top of|clash\w*|underneath)\b/i;
