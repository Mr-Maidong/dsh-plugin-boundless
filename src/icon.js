/**
 * 图标：与包根 `icon.svg` 同一份画。
 *
 * 为什么同时留一份字符串：`icon.svg` 是给插件管理页读的静态资源；面板的
 * 页头按钮要一个 16px 的内联 SVG（颜色跟 currentColor 走，不引图标依赖）。
 * 两处同一份几何，改的时候一起改。
 */

/** 包根 icon.svg 的原文。 */
export const BOUNDLESS_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96" role="img" aria-label="Boundless canvas">
  <rect x="3" y="3" width="90" height="90" rx="20" fill="#0a0f16"/>
  <g transform="translate(21 21) scale(2.25)" fill="#7ea6ff">
    <path d="M2.77 14.74L14.19 3.33A3.12 3.12 0 0 1 18.61 3.33L20.77 5.49A1.52 1.52 0 0 1 20.77 7.63L7.32 21.09A1.76 1.76 0 0 1 6.07 21.60L3.76 21.60A1.36 1.36 0 0 1 2.40 20.24L2.40 15.65A1.28 1.28 0 0 1 2.77 14.74Z"/>
  </g>
  <g transform="translate(21 21) scale(2.25)" fill="#cfe0ff">
    <path d="M21.60 14.55L21.60 19.84A1.76 1.76 0 0 1 19.84 21.60L11.66 21.60A0.72 0.72 0 0 1 11.15 20.37L18.32 13.20A1.92 1.92 0 0 1 21.60 14.55Z"/>
  </g>
</svg>
`
