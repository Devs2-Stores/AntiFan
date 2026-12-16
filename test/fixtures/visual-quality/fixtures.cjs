'use strict';
// Corpus for src/main/qa/scanners/visual-quality-scanner.ts, run by
// test/e2e/visual-quality-fixtures-probe.cjs at 375x667 (mobile) and 1440x900 (desktop).
//
// expect.rules:   every listed ruleId must be reported on expect.viewports (default: both).
// scanner:        'image-frame' runs src/main/qa/scanners/image-frame-scanner.ts instead of the visual-quality scanner.
// thresholds:     true uses thresholds.json; an object is merged over it (for example a titleScale range).
// expect.absent:  none of these ruleIds may be reported on any viewport.
// expect.control: no finding at all on any viewport.
// expect.absentBy: { <viewport>: [ruleIds] } that viewport must not report.
// expect.indeterminateAtLeast: stats.contrastIndeterminate floor (text over imagery).
// scanOptions:    extra VisualQualityScanOptions for this fixture (for example timedWidgetWaitMs).
// expect.truncatedMatch: some stats.truncatedReasons entry must match this RegExp on every viewport.
// expect.noTimedWait: the scan must not wait for a timed popup (stats.timedWidgets absent).
// expect.critical: these ruleIds must be reported with severity 'critical' on expect.viewports.

const page = (body, head = '') => `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html,body{margin:0;font:16px/1.5 Arial,sans-serif;color:#111;background:#fff}${head}</style></head>
<body>${body}</body></html>`;

// 2x2 PNG used as a photographic backdrop.
const IMG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mNkYPhfz8DAwMDAxMDAAAAWBAIBAo5o2gAAAABJRU5ErkJggg==';

// Page content shared with the layout-integrity corpus (test/fixtures/visual-qa/kit).
const kit = (name) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'visual-qa', 'kit', `${name}.html`), 'utf8');
// Fixtures flagged `thresholds: true` are scanned with test/fixtures/visual-quality/thresholds.json.
const OPEN_PANEL = '<script>document.querySelector("[data-action=open-panel]").click()</script>';
// <img data-paint="WxH"> gets a canvas-painted PNG of exactly W x H file pixels and
// data-paint-srcset="WxH 2x" the same as a srcset candidate, so no binary sits in the corpus.
const PAINT = `<script>(() => {
  const png = (spec) => { const [w, h] = spec.split('x').map(Number); const c = document.createElement('canvas'); c.width = w; c.height = h; const g = c.getContext('2d'); const grad = g.createLinearGradient(0, 0, w, h); grad.addColorStop(0, '#c33'); grad.addColorStop(1, '#36c'); g.fillStyle = grad; g.fillRect(0, 0, w, h); return c.toDataURL('image/png'); };
  document.querySelectorAll('img[data-paint]').forEach((img) => { img.src = png(img.dataset.paint); });
  document.querySelectorAll('img[data-paint-srcset]').forEach((img) => { const [size, density] = img.dataset.paintSrcset.split(' '); img.srcset = png(size) + ' ' + density; });
})()</script>`;
// A 400px content image: 400x200 at desktop, 327x163.5 at the 375px mobile viewport (DPR 2).
const paintedImage = (img) => page(`<main><h1>Bộ sưu tập</h1>${img}</main>${PAINT}`, 'main{padding:24px}img{display:block;width:100%;max-width:400px;height:auto}');

module.exports = [
  {
    id: 'rule-rhythm-stacked-header-and-link',
    html: page(`<main><header><h2>Cấu hình</h2><a href="#plans">So sánh các gói</a></header>
      <div aria-hidden="true"></div><section id="plans"><h3><a href="#">Hộ gia đình</a></h3><span>3–10 kWp</span></section></main>`,
      `header{border-bottom:1px solid #ccc;padding-bottom:24px}header a{display:flex}
       main>div{height:1px;background:#999;margin:48px 0}a{position:relative;text-decoration:none}
       a:after{content:"";position:absolute;bottom:0;left:0;width:100%;height:1px;background:currentColor}
       section{display:flex;justify-content:space-between;border-bottom:2px solid;padding-bottom:10px}h3{margin:0}h3 a{display:inline-flex}`),
    expect: { rules: ['link-underline-overrun', 'redundant-divider', 'heading-double-rule'] },
  },
  {
    id: 'rule-rhythm-scroll-reveal',
    html: page(`<header>Dịch vụ</header><div aria-hidden="true"></div>
      <script>const line=document.querySelector('div');
        new IntersectionObserver(([v])=>{if(v.isIntersecting) line.style.transform='scaleX(1)'}).observe(line)</script>`,
      `body{min-height:700vh}header{padding-top:130vh;border-bottom:1px solid}
       div{height:1px;background:#555;margin-top:48px;transform:scaleX(0);transition:transform .12s}`),
    expect: { rules: ['redundant-divider'] },
  },
  {
    id: 'rule-rhythm-view-timeline',
    html: page(`<header>Dịch vụ</header><div aria-hidden="true"></div>`,
      `body{min-height:400vh}header{padding-top:86vh;border-bottom:1px solid}
       @keyframes reveal{from{transform:scaleX(0)}to{transform:scaleX(1)}}
       div{height:1px;background:#555;margin-top:32px;transform-origin:left;animation:reveal linear both;
           animation-timeline:view();animation-range:entry 0% cover 48%}`),
    expect: { rules: ['redundant-divider'] },
  },
  {
    id: 'rule-rhythm-never-painted-or-hover-only',
    html: page(`<header>Liên hệ</header><div aria-hidden="true"></div>`,
      `body{min-height:450vh}header{padding-top:130vh;border-bottom:1px solid}
       div{height:1px;background:#555;margin-top:48px;transform:scaleX(0)}header:hover+div{transform:scaleX(1)}`),
    expect: { absent: ['redundant-divider'] },
  },
  {
    id: 'rule-rhythm-skip-end-does-not-scroll-to-trigger-effects',
    html: page(`<header>Giá</header><div aria-hidden="true"></div>
      <script>addEventListener('scroll',()=>document.querySelector('div').style.transform='none')</script>`,
      `header{margin-top:140vh;border-bottom:1px solid}div{height:1px;background:#555;transform:scaleX(0)}`),
    scanOptions: { skipPageEnd: true },
    expect: { absent: ['redundant-divider'] },
  },
  {
    id: 'rule-rhythm-adjacent-bordered-sections',
    html: page('<section>Tổng quan</section><section>Bảng dịch vụ</section>',
      'section:first-child{border-bottom:1px solid #666}section+section{margin-top:24px;border-top:1px solid #666}'),
    expect: { rules: ['redundant-divider'] },
  },
  {
    id: 'rule-rhythm-mobile-only-stretched-anchor',
    html: page('<a href="#">Chi tiết</a>', 'a{display:inline-block;text-decoration:none;border-bottom:1px solid}@media(max-width:500px){a{display:block}}'),
    expect: { rules: ['link-underline-overrun'], viewports: ['mobile'], absentBy: { desktop: ['link-underline-overrun'] } },
  },
  {
    id: 'rule-rhythm-legitimate-separators',
    html: page(`<main><header><a href="#">Chi tiết</a></header>Khoảng giữa<hr>
      <div class="card">Cơ bản</div><div class="card">Nâng cao</div>
      <nav><a href="#">Hồ sơ</a></nav><article><h3><a href="#">Giá</a></h3><p>Giá đã gồm thuế</p></article>
      <table><tr><td>Sản phẩm</td></tr><tr><td>Giá</td></tr></table>
      <a class="hidden-line" href="#">Hỗ trợ</a><div role="progressbar"></div></main>`,
      `header,nav a,article,td{border-bottom:1px solid}nav a,.hidden-line{display:block}
       .card{border:1px solid;margin-block:12px}a{position:relative}header a{display:inline-block}
       .hidden-line:after{content:"";position:absolute;bottom:0;height:1px;width:100%;background:#111;transform:scaleX(0)}
       [role=progressbar]{height:2px;background:#555}`),
    expect: { absent: ['link-underline-overrun', 'redundant-divider', 'heading-double-rule'] },
  },
  {
    id: 'rule-rhythm-hidden-strokes-and-wide-spacing',
    html: page(`<section>Chọn gói</section><div class="clear"></div>
      <h2><a href="#">Dịch vụ</a></h2><hr><a href="#">Tất cả</a>`,
      `section{border-bottom:1px solid}div{height:1px;background:transparent;margin-top:12px}
       h2{border-bottom:2px solid transparent}hr{margin-block:100px}a{display:block;position:relative;text-decoration:none}
       a::after{content:"";height:1px;width:100%;background:#333;position:absolute;bottom:0;opacity:0}`),
    expect: { absent: ['link-underline-overrun', 'redundant-divider', 'heading-double-rule'] },
  },
  {
    id: 'label-geometry-switch-pressed-left',
    html: page('<div><button aria-pressed="true">Hàng ghép LTL</button><button aria-pressed="false">Nguyên xe FTL</button></div>',
      'div{display:flex}button{border:0;padding:0;min-height:36px;background:none}button[aria-pressed=true]{background:#0b253a;color:white}'),
    expect: { rules: ['control-label-inset', 'control-label-gap'], absent: ['tap-target-tiny','control-label-clipped'] },
  },
  {
    id: 'label-geometry-nested-reversed-panel',
    html: page('<div id="panel" dir="rtl"><button role="tab">Chuyến lẻ</button><button role="tab" aria-selected="true"><span>Nguyên xe</span> FTL</button></div>',
      'div{display:flex}button{border:0;padding:0;height:38px;background:none}button[aria-selected]{background:#0b253a;color:white}'),
    scanOptions: { scopeSelector: '#panel', skipFloating: true },
    expect: { rules: ['control-label-inset', 'control-label-gap'] },
  },
  {
    id: 'label-geometry-filled-chip-no-gap-error',
    html: page('<nav><button>Tất cả tuyến</button><button>Bắc – Nam</button></nav>',
      'nav{display:flex;gap:8px}button{padding:0;border:0;background:none;min-height:38px}button:first-child{background:#a32010;color:#fff}'),
    expect: { rules: ['control-label-inset'], absent: ['control-label-gap'] },
  },
  {
    id: 'label-geometry-responsive-tabs',
    html: page('<nav><button>Tra cước FTL / LTL</button><button>Tra mã vận đơn</button></nav>',
      'nav{display:flex}button{height:40px;padding:0;border:0;background:transparent}@media(max-width:767px){button{flex:1}}'),
    expect: { rules: ['control-label-gap'], viewports: ['desktop'], absentBy: { mobile: ['control-label-gap'] }, absent: ['control-label-inset'] },
  },
  {
    id: 'label-geometry-cut-off-cta',
    html: page('<button><span>Nhận bảng cước hợp đồng</span></button>',
      'button{display:flex;align-items:center;width:90px;height:40px}span{overflow:hidden;white-space:nowrap}'),
    expect: { rules: ['control-label-clipped'] },
  },
  {
    id: 'label-geometry-controls-not-defects',
    html: page(`<nav><button>Tra cước<span hidden>Không hiển thị</span></button><button>Tra mã</button></nav>
      <div><button>Tất cả tuyến</button><button>Bắc – Nam</button></div>
      <button hidden>Không nhìn thấy</button><button aria-label="Mở">+</button>
      <a href="#x">Chính sách</a> và <a href="#y">điều khoản</a>`,
    'nav,div{display:flex}button{padding:0;height:40px;min-width:36px;border:0;background:none}nav button{flex:1;background:#123;color:white}div{gap:8px}'),
    expect: { absent: ['control-label-inset', 'control-label-gap', 'control-label-clipped'] },
  },
  {
    id: 'label-geometry-threshold-hit-area',
    html: page('<button aria-label="Lọc" style="width:32px;height:32px"></button>'),
    thresholds: { minTapHitPx: 40 },
    expect: { rules: ['tap-target-tiny'], viewports: ['mobile'], absentBy: { desktop: ['tap-target-tiny'] } },
  },
  {
    id: 'label-geometry-floating-only-whitespace',
    html: page('<ul><li><p>Giấy phép</p></li></ul><button aria-label="Gọi"></button>',
      'ul,li,p{margin:0;padding:0}button{position:fixed;top:0;right:0;width:42px;height:42px;background:#111}'),
    expect: { absent: ['floating-widget-overlap','invisible-click-blocker'] },
  },
  {
    id: 'label-geometry-floating-real-line',
    html: page('<p>Giấy phép và triển khai</p><button aria-label="Gọi"></button>',
      'p{margin:0}button{position:fixed;top:0;left:0;width:42px;height:42px;background:#111}'),
    expect: { rules: ['floating-widget-overlap'] },
  },
  {
    id: 'label-geometry-hidden-content',
    html: page('<header hidden>Khuyến mãi 1900 0000</header><a href="#main" style="position:absolute;top:-64px">Đến nội dung</a><p>Thật<span hidden>1900 0000</span></p>',
      'header,a{font:16px monospace}'),
    expect: { absent: ['mono-vi-label','placeholder-demo-data'] },
  },
  {
    id: 'label-geometry-stale-next-event',
    html: page('<article><div><span>Khai giảng kế tiếp</span></div><h3>Thiết kế</h3><p>Khai giảng <strong>15/06/2020</strong></p></article>'),
    expect: { rules: ['stale-upcoming-date'] },
  },
  {
    id: 'label-geometry-historical-and-ambiguous-dates',
    html: page(`<article><span hidden>Khai giảng kế tiếp</span>15/06/2020</article>
      <article>Khai giảng kế tiếp: <b>31/02/2020</b></article>
      <article>Ngày đăng: 15/06/2020</article><article>Sự kiện sắp tới <span>15/06/2099</span></article>
      <article>Khai giảng kế tiếp: <s>15/06/2020</s> 30/06/2099</article>`),
    expect: { absent: ['stale-upcoming-date'] },
  },
  {
    id: 'contrast-low-gray-text',
    html: page('<main style="padding:24px"><p style="color:#b5b5b5">Phí vận chuyển và thuế được xác nhận tại bước thanh toán.</p></main>'),
    expect: { rules: ['contrast-low'] },
  },
  {
    id: 'contrast-hover-yellow-on-yellow-button',
    html: page('<main style="padding:24px"><a href="#x" class="cta">Xem quy trình chi tiết</a></main>', '.cta{display:inline-block;padding:12px 24px;background:#1f2328;color:#fff;font-weight:700}.cta:hover{background:#d9a300;color:#e6b000}'),
    expect: { rules: ['contrast-low-hover'], absent: ['contrast-low'] },
  },
  {
    id: 'contrast-hover-readable-control',
    html: page('<main style="padding:24px"><a href="#x" class="cta">Xem thêm</a></main>', '.cta{display:inline-block;padding:12px 24px;background:#1f2328;color:#fff}.cta:hover{background:#d9a300;color:#111}'),
    expect: { control: true },
  },
  {
    id: 'contrast-hover-beaten-by-active-state',
    html: page('<main style="padding:24px"><a href="#x" class="chip is-active">Tất cả</a></main>', '.chip{display:inline-block;padding:8px 16px;background:#fff;color:#111}.chip:hover{background:#d9a300}.chip.is-active{background:#14532d;color:#fff}'),
    expect: { control: true },
  },
  {
    id: 'contrast-freeship-green-on-pink',
    html: page('<main style="padding:24px"><div style="background:#fde8e8;padding:12px"><strong style="color:#16a34a;font-size:13px;font-weight:700">Chúc mừng bạn! Đơn hàng đã được miễn phí vận chuyển</strong></div></main>'),
    expect: { rules: ['contrast-low'] },
  },
  {
    id: 'contrast-large-text-uses-3to1',
    // #767676 on white is 4.54:1 (passes normal); #949494 is 3.03:1: fails normal, passes large.
    html: page('<main style="padding:24px"><h1 style="font-size:32px;color:#949494">Tiêu đề lớn</h1></main>'),
    expect: { control: true },
  },
  {
    id: 'contrast-dark-on-white-control',
    html: page('<main style="padding:24px"><h2>Sản phẩm nổi bật</h2><p>Chữ đen trên nền trắng đạt chuẩn tương phản.</p><a href="#x" style="color:#0b57d0">Xem thêm</a></main>'),
    expect: { control: true },
  },
  {
    id: 'contrast-text-over-image-is-indeterminate',
    html: page(`<section style="position:relative;height:320px;overflow:hidden">
  <img src="${IMG}" alt="" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover">
  <h2 style="position:absolute;left:24px;bottom:24px;margin:0;color:#fff">BUILD PC &amp; LAPTOP CHÍNH HÃNG</h2>
</section>`),
    expect: { absent: ['contrast-low'], indeterminateAtLeast: 1 },
  },
  {
    id: 'contrast-text-on-gradient-is-indeterminate',
    html: page('<div style="padding:32px;background:linear-gradient(90deg,#000,#fff)"><p style="color:#777">Chữ trên nền gradient</p></div>'),
    expect: { absent: ['contrast-low'], indeterminateAtLeast: 1 },
  },
  {
    // Gradient headline: the glyphs paint the background through a transparent fill.
    id: 'contrast-gradient-clipped-text-is-indeterminate',
    html: page('<main style="padding:24px"><h2 style="font-size:28px;background:linear-gradient(90deg,#e11d48,#7c3aed);-webkit-background-clip:text;background-clip:text;color:transparent;-webkit-text-fill-color:transparent">Siêu sale cuối tuần</h2></main>'),
    expect: { absent: ['contrast-low'], indeterminateAtLeast: 1 },
  },
  {
    // Fill colour wins over color: grey fill on white fails even though color is black.
    id: 'contrast-uses-the-text-fill-colour',
    html: page('<main style="padding:24px"><p style="color:#000;-webkit-text-fill-color:#c4c4c4">Giao hàng miễn phí cho đơn từ 500.000₫</p></main>'),
    expect: { rules: ['contrast-low'] },
  },
  {
    id: 'contrast-text-mid-fade-in-is-indeterminate',
    html: page('<main style="padding:24px"><div class="fx"><p style="color:#4d657a">Bộ sưu tập tuyển chọn • Xuân hè</p></div></main>', '@keyframes fx-in{from{opacity:.2}to{opacity:1}}.fx{animation:fx-in 30s linear both}'),
    expect: { absent: ['contrast-low'], indeterminateAtLeast: 1 },
  },
  {
    id: 'contrast-static-low-opacity-text-is-flagged',
    html: page('<main style="padding:24px"><div style="opacity:.2"><p style="color:#4d657a">Bộ sưu tập tuyển chọn • Xuân hè</p></div></main>'),
    expect: { rules: ['contrast-low'] },
  },
  {
    id: 'contrast-static-low-opacity-under-a-transform-animation-is-flagged',
    html: page('<main style="padding:24px"><div class="mq" style="opacity:.2"><p style="color:#4d657a">Bộ sưu tập tuyển chọn • Xuân hè</p></div></main>', '@keyframes mq-run{from{transform:translateX(0)}to{transform:translateX(-10px)}}.mq{animation:mq-run 4s linear infinite}'),
    expect: { rules: ['contrast-low'] },
  },
  {
    id: 'contrast-disabled-control-exempt',
    html: page('<main style="padding:24px"><button disabled style="color:#c8c8c8;background:#fff;border:1px solid #ddd;min-width:48px;min-height:48px">Hết hàng</button></main>'),
    expect: { control: true },
  },
  {
    id: 'tap-compact-icon-button-clean',
    html: page('<header style="display:flex;justify-content:flex-end;padding:16px"><button aria-label="Xóa" style="width:34px;height:32px;border:0;background:#eee">×</button></header>'),
    expect: { control: true },
  },
  {
    id: 'tap-tiny-icon-button',
    html: page('<header style="padding:16px"><button aria-label="Đóng" style="width:16px;height:16px;padding:0;border:0;background:#eee"></button></header>'),
    expect: { rules: ['tap-target-tiny'], viewports: ['mobile'] },
  },
  {
    id: 'tap-inline-link-exempt',
    html: page('<main style="padding:24px"><p>Vui lòng đọc <a href="#policy">chính sách đổi trả</a> trước khi đặt hàng để tránh nhầm lẫn khi nhận sản phẩm.</p></main>'),
    expect: { control: true },
  },
  {
    id: 'tap-large-controls-control',
    html: page('<main style="padding:24px;display:flex;gap:12px"><button style="min-width:48px;min-height:48px">Mua</button><a href="#c" style="display:inline-flex;min-width:48px;min-height:48px;align-items:center">Giỏ</a></main>'),
    expect: { control: true },
  },
  {
    id: 'floating-bell-covers-banner-cta',
    html: page(`<section style="position:relative;height:100vh;background:#1b1d22">
  <a href="#monitors" style="position:absolute;left:16px;bottom:72px;display:inline-block;padding:14px 18px;background:#fff;color:#111;font-weight:700">TẦN SỐ QUÉT CAO · XEM NGAY</a>
</section>
<div style="height:600px"></div>
<button aria-label="Thông báo" style="position:fixed;left:12px;bottom:64px;width:48px;height:48px;border:0;background:#c00;color:#fff;z-index:50">!</button>`),
    expect: { rules: ['floating-widget-overlap'] },
  },
  {
    id: 'floating-widget-covers-footer-link-at-end',
    html: page(`<main style="height:1400px;padding:24px"><p>Nội dung</p></main>
<footer style="padding:8px 16px 20px"><a href="#hotline" style="display:inline-block;padding:14px 0">Hotline 1900 1234</a></footer>
<div role="complementary" style="position:fixed;right:auto;left:8px;bottom:8px;width:56px;height:56px;border-radius:50%;background:#0a7;z-index:20"></div>`),
    expect: { rules: ['floating-widget-overlap'] },
  },
  {
    id: 'floating-widget-hidden-by-footer-observer',
    html: page(`<main style="height:1400px;padding:24px 24px 24px 96px"><p>Nội dung</p></main>
<footer style="padding:8px 16px 20px"><a href="#hotline" style="display:inline-block;padding:14px 0">Hotline 1900 1234</a></footer>
<div class="toast" role="complementary" style="position:fixed;left:8px;bottom:8px;width:56px;height:56px;border-radius:50%;background:#0a7;z-index:20"></div>
<script>new IntersectionObserver(function (entries) { document.querySelector('.toast').hidden = entries[entries.length - 1].isIntersecting; }).observe(document.querySelector('footer'));</script>`),
    expect: { absent: ['floating-widget-overlap'] },
  },
  {
    id: 'floating-toast-slides-out-when-footer-shows',
    html: page(`<style>.toast{position:fixed;left:8px;bottom:8px;width:240px;height:96px;background:#0a7;z-index:20;transition:transform .4s ease,opacity .4s ease,visibility .4s}.toast:not(.is-visible){transform:translateX(-120%);opacity:0;visibility:hidden}</style>
<main style="height:1400px;padding:24px 24px 24px 280px"><p>Nội dung</p></main>
<footer style="padding:8px 16px 20px"><a href="#hotline" style="display:inline-block;padding:14px 0">Hotline 1900 1234</a></footer>
<div class="toast is-visible" role="complementary"></div>
<script>new IntersectionObserver(function (entries) { document.querySelector('.toast').classList.toggle('is-visible', !entries[entries.length - 1].isIntersecting); }).observe(document.querySelector('footer'));</script>`),
    expect: { absent: ['floating-widget-overlap'] },
  },
  {
    id: 'floating-toast-slides-in-over-footer-link',
    html: page(`<style>.toast{position:fixed;left:8px;bottom:8px;width:240px;height:96px;background:#0a7;z-index:20;transition:transform .4s ease,opacity .4s ease,visibility .4s}.toast:not(.is-visible){transform:translateX(-120%);opacity:0;visibility:hidden}</style>
<main style="height:1400px;padding:24px 24px 24px 280px"><p>Nội dung</p></main>
<footer style="padding:8px 16px 20px"><a href="#hotline" style="display:inline-block;padding:14px 0">Hotline 1900 1234</a></footer>
<div class="toast" role="complementary"></div>
<script>new IntersectionObserver(function (entries) { document.querySelector('.toast').classList.toggle('is-visible', entries[entries.length - 1].isIntersecting); }).observe(document.querySelector('footer'));</script>`),
    expect: { rules: ['floating-widget-overlap'] },
  },
  {
    // A pop-sale style card hidden until its timer fires: graded once it shows, not read as absent.
    id: 'floating-timed-toast-appears-over-links',
    html: page(`<style>.pop-sale{position:fixed;left:8px;bottom:8px;width:240px;height:96px;background:#0a7;color:#fff;z-index:20}main p{margin:0;height:48px}</style>
<main style="padding:0 24px">${Array.from({ length: 60 }, (_, i) => `<p><a href="#p${i}" style="display:inline-block;padding:12px 0">Sản phẩm ${i + 1}</a></p>`).join('')}</main>
<div class="pop-sale" hidden><a href="#deal">Giày da vừa được mua</a></div>
<script>setTimeout(function () { document.querySelector('.pop-sale').hidden = false; }, 1200);</script>`),
    expect: { rules: ['floating-widget-overlap'] },
  },
  {
    // Never shows inside the wait: the overlap is reported as unmeasured, never as a clean pass.
    id: 'floating-timed-toast-never-shows',
    scanOptions: { timedWidgetWaitMs: 1000 },
    html: page(`<style>.pop-sale{position:fixed;left:8px;bottom:8px;width:240px;height:96px;background:#0a7;color:#fff;z-index:20}main p{margin:0;height:48px}</style>
<main style="padding:0 24px">${Array.from({ length: 60 }, (_, i) => `<p><a href="#p${i}" style="display:inline-block;padding:12px 0">Sản phẩm ${i + 1}</a></p>`).join('')}</main>
<div class="pop-sale" hidden><a href="#deal">Giày da vừa được mua</a></div>`),
    expect: { absent: ['floating-widget-overlap'], truncatedMatch: /timed widget .*pop-sale.* stayed hidden/ },
  },
  {
    // A newsletter modal and a full-width cookie bar that stay hidden are overlays, not timed toasts: no wait.
    id: 'floating-hidden-modal-is-not-waited-for',
    html: page(`<style>.newsletter-modal{position:fixed;inset:0;display:none;background:rgba(0,0,0,.5)}.cookie-bar{position:fixed;left:0;right:0;bottom:0;height:80px;visibility:hidden;background:#333;color:#fff}</style>
<main style="height:1600px;padding:24px"><p>Nội dung</p></main>
<div class="newsletter-modal"><form><input placeholder="Email"><button>Đăng ký</button></form></div>
<div class="cookie-bar notification-bar">Chúng tôi dùng cookie <button>Đồng ý</button></div>`),
    expect: { control: true, noTimedWait: true },
  },
  {
    id: 'floating-widget-clear-of-content-control',
    html: page(`<main style="padding:24px 96px 24px 24px;height:1200px"><p>Nội dung có lề phải rộng để bong bóng chat không che chữ.</p></main>
<footer style="padding:24px 96px 120px 24px"><a href="#a" style="display:inline-block;min-height:48px">Liên hệ</a></footer>
<div style="position:fixed;right:16px;bottom:16px;width:56px;height:56px;border-radius:50%;background:#0a7"></div>`),
    expect: { absent: ['floating-widget-overlap'] },
  },
  {
    id: 'floating-modal-dialog-is-not-a-widget',
    html: page(`<main style="padding:24px"><p>Nội dung trang</p></main>
<div role="dialog" aria-modal="true" style="position:fixed;left:16px;top:16px;width:200px;height:120px;background:#fff;border:1px solid #333"><button style="min-width:48px;min-height:48px">Đóng</button></div>`),
    expect: { absent: ['floating-widget-overlap'] },
  },
  {
    id: 'sr-only-text-is-not-graded',
    html: page('<main style="padding:24px"><label for="q" style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;color:#fff">Tìm kiếm sản phẩm</label><input id="q" style="min-height:48px;width:240px"></main>'),
    expect: { control: true },
  },
  {
    id: 'off-canvas-drawer-is-not-graded',
    html: page(`<main style="padding:24px"><p>Trang chủ</p></main>
<aside style="position:fixed;top:0;right:0;width:320px;height:100%;background:#fff;transform:translateX(100%)">
  <button aria-label="Đóng" style="width:24px;height:24px;padding:0;border:0;background:#eee"></button>
  <p style="color:#c4c4c4">Giỏ hàng trống</p>
</aside>`),
    expect: { control: true },
  },
  {
    id: 'skip-link-parked-above-page-is-not-graded',
    html: page('<a href="#main" style="position:absolute;left:8px;top:-60px;padding:4px 8px">Bỏ qua đến nội dung chính</a><main id="main" style="padding:24px"><p>Nội dung</p></main>'),
    expect: { control: true },
  },
  {
    id: 'transparent-fixed-wrapper-blocks-clicks',
    html: page(`<section style="position:relative;height:100vh;background:#1b1d22">
  <a href="#cat" style="position:absolute;left:24px;bottom:150px;display:inline-block;padding:14px 18px;background:#fff;color:#111;font-weight:700">MUA SẮM THEO DANH MỤC</a>
</section>
<div style="height:600px"></div>
<div class="popup-noti" style="position:fixed;left:0;bottom:0;width:300px;height:240px;z-index:60">
  <button aria-label="Thông báo" style="position:absolute;left:12px;bottom:12px;width:48px;height:48px;border:0;background:#c00"></button>
</div>`),
    // 300x240 is > 15% of a 375x667 viewport, so on mobile it is not treated as a widget.
    expect: { rules: ['invisible-click-blocker'], viewports: ['desktop'], absent: ['floating-widget-overlap'] },
  },
  {
    id: 'preview-chrome-is-ignored',
    html: page(`<main style="padding:24px;height:900px"><p>Nội dung</p></main>
<footer style="padding:0 16px 16px"><a href="#f" style="display:inline-block;min-height:48px;padding-top:12px">Chính sách</a></footer>
<div id="preview-bar-iframe" style="position:fixed;left:0;bottom:0;width:40%;height:60px;background:#39c"><a href="#rm" style="color:#9cf;font-size:12px">Remove preview</a></div>`),
    expect: { absent: ['floating-widget-overlap', 'contrast-low'] },
  },
  {
    id: 'admin-bar-chrome-is-ignored',
    html: page(`<main style="padding:24px;height:900px"><p>Nội dung</p></main>
<footer style="padding:0 16px 16px"><a href="#f" style="display:inline-block;min-height:48px;padding-top:12px">Chính sách</a></footer>
<div id="admin_bar_iframe" style="position:fixed;left:0;bottom:0;width:40%;height:60px;background:#39c"><a href="#rm" style="color:#9cf;font-size:12px">Quản trị</a></div>`),
    expect: { absent: ['floating-widget-overlap', 'contrast-low'] },
  },
  { id: 'font-below-min-bad', thresholds: true, html: kit('min-font-size-bad'), expect: { rules: ['font-below-min'] } },
  { id: 'font-below-min-good', thresholds: true, html: kit('min-font-size-good'), expect: { control: true } },
  { id: 'control-height-band-bad', thresholds: true, html: kit('control-height-band-bad'), expect: { rules: ['control-height-band'] } },
  { id: 'control-height-band-good', thresholds: true, html: kit('control-height-band-good'), expect: { control: true } },
  { id: 'wrapped-label-bad', thresholds: true, html: kit('wrapped-label-bad'), expect: { rules: ['wrapped-label'] } },
  { id: 'wrapped-label-good', thresholds: true, html: kit('wrapped-label-good'), expect: { control: true } },
  {
    id: 'wrapped-label-accordion-good',
    thresholds: true,
    html: page(`<main style="padding:16px">
<h1>Câu hỏi thường gặp</h1>
<section>
  <h3 style="margin:0;font-size:18px;line-height:1.4">
    <button type="button" aria-expanded="false" aria-controls="faq-a1" style="width:220px;min-height:48px;padding:12px;border:1px solid #111;background:#fff;color:#111;font:inherit;text-align:left;cursor:pointer">Chính sách đổi trả và bảo hành sản phẩm nội thất có áp dụng cho hàng đặt riêng không?</button>
  </h3>
  <div id="faq-a1" hidden><p>Có áp dụng theo điều kiện bảo hành.</p></div>
  <details style="margin-top:12px">
    <summary role="button" style="width:220px;min-height:48px;padding:12px;border:1px solid #111;background:#fff;color:#111;font-size:16px;line-height:1.4;cursor:pointer">Thời gian giao hàng toàn quốc và lắp đặt tại nhà mất bao nhiêu ngày?</summary>
    <p>3 đến 5 ngày làm việc.</p>
  </details>
  <details style="margin-top:12px">
    <summary style="width:220px;min-height:48px;padding:8px;border:1px solid #111;background:#fff;color:#111;font-size:16px;line-height:1.4;cursor:pointer"><button type="button" style="width:100%;min-height:44px;border:0;background:transparent;color:#111;font:inherit;text-align:left;cursor:pointer">Hướng dẫn vệ sinh và bảo quản gỗ tự nhiên đúng cách tại nhà</button></summary>
    <p>Lau bằng khăn ẩm mềm.</p>
  </details>
</section>
</main>`),
    expect: { absent: ['wrapped-label'] },
  },
  {
    id: 'wrapped-label-cta-aria-outside-heading-bad',
    thresholds: true,
    html: page(`<main style="padding:16px">
<h1>Danh mục sản phẩm</h1>
<div style="margin-top:12px">
  <button type="button" aria-expanded="false" aria-controls="filter-panel" style="width:110px;min-height:44px;padding:6px 8px;border:1px solid #111;background:#fff;color:#111;font-size:16px;line-height:1.4;cursor:pointer">Lọc sản phẩm theo danh mục</button>
</div>
<div id="filter-panel" hidden></div>
</main>`),
    expect: { rules: ['wrapped-label'] },
  },
  {
    id: 'wrapped-label-heading-button-no-aria-bad',
    thresholds: true,
    html: page(`<main style="padding:16px">
<h1>Sản phẩm nổi bật</h1>
<h3 style="margin:12px 0 0"><button type="button" style="width:100px;min-height:44px;padding:6px 8px;border:1px solid #111;background:#fff;color:#111;font-size:16px;line-height:1.4;cursor:pointer">Xem tất cả sản phẩm mới</button></h3>
</main>`),
    expect: { rules: ['wrapped-label'] },
  },
  { id: 'tap-target-hit-area-bad', thresholds: true, html: kit('tap-target-hit-area-bad'), expect: { rules: ['tap-target-tiny'], viewports: ['mobile'], absentBy: { desktop: ['tap-target-tiny'] } } },
  { id: 'tap-target-hit-area-good', thresholds: true, html: kit('tap-target-hit-area-good'), expect: { control: true } },
  { id: 'icon-stroke-mismatch-bad', thresholds: true, html: kit('icon-stroke-bad'), expect: { rules: ['icon-stroke-mismatch'] } },
  { id: 'icon-stroke-mismatch-good', thresholds: true, html: kit('icon-stroke-good'), expect: { control: true } },
  { id: 'overlay-fit-bad', thresholds: true, html: kit('overlay-fit-bad') + OPEN_PANEL, expect: { rules: ['overlay-fit'] } },
  { id: 'overlay-fit-good', thresholds: true, html: kit('overlay-fit-good') + OPEN_PANEL, expect: { control: true } },
  { id: 'title-scale-bad', thresholds: true, html: kit('title-scale-bad'), expect: { rules: ['title-scale'], viewports: ['mobile'], absentBy: { desktop: ['title-scale'] } } },
  { id: 'title-scale-good', thresholds: true, html: kit('title-scale-good'), expect: { control: true } },
  { id: 'title-scale-range-bad', thresholds: { titleScale: { h1: [28, 40], h2: [28, 32], h3: [20, 26], h4: [16, 20] } }, html: kit('title-scale-good'), expect: { rules: ['title-scale'], viewports: ['mobile'], absentBy: { desktop: ['title-scale'] } } },
  { id: 'title-scale-range-good', thresholds: { titleScale: { h1: [28, 40], h2: [20, 28], h3: [18, 22], h4: [16, 18] } }, html: kit('title-scale-good'), expect: { control: true } },
  { id: 'title-scale-chrome-good', thresholds: true, html: kit('title-scale-chrome-good'), expect: { absent: ['title-scale'] } },
  { id: 'title-scale-chrome-range-bad', thresholds: { titleScale: { h1: [28, 40], h2: [20, 28], h3: [18, 22], h4: [16, 18] } }, html: kit('title-scale-chrome-good'), expect: { rules: ['title-scale'], viewports: ['mobile'], absentBy: { desktop: ['title-scale'] } } },
  { id: 'title-scale-section-header-bad', thresholds: true, html: kit('title-scale-section-header-bad'), expect: { rules: ['title-scale'], viewports: ['mobile'] } },
  { id: 'input-height-band-bad', thresholds: true, html: kit('input-height-band-bad'), expect: { rules: ['input-height-band'] } },
  { id: 'input-height-band-good', thresholds: true, html: kit('input-height-band-good'), expect: { control: true } },
  { id: 'input-height-band-custom-band-good', thresholds: { inputHeightBandPx: 16 }, html: kit('input-height-band-bad'), expect: { absent: ['input-height-band'] } },
  { id: 'image-crop-bad', scanner: 'image-frame', html: kit('image-crop-bad'), expect: { rules: ['image-crop'], absentBy: { desktop: ['image-low-res'] } } },
  { id: 'image-crop-good', scanner: 'image-frame', html: kit('image-crop-good'), expect: { control: true } },
  // A 400x200 file in a 320x160 box is sharp at DPR 1 and 1.6x upscaled on a DPR 2 phone.
  { id: 'image-low-res-bad', scanner: 'image-frame', html: kit('image-crop-good').replace('width:240px;height:120px', 'width:320px;height:160px'), expect: { rules: ['image-low-res'], viewports: ['mobile'], absent: ['image-crop'], absentBy: { desktop: ['image-low-res'] } } },
  { id: 'image-distorted-bad', scanner: 'image-frame', html: kit('image-crop-good').replace('height:120px;object-fit:cover', 'height:240px'), expect: { rules: ['image-distorted'], absent: ['image-crop'], absentBy: { desktop: ['image-low-res'] } } },
  { id: 'image-distorted-good', scanner: 'image-frame', html: kit('image-crop-good').replace('object-fit:cover', ''), expect: { control: true } },
  { id: 'image-distorted-contain-good', scanner: 'image-frame', html: kit('image-crop-good').replace('height:120px;object-fit:cover', 'height:240px;object-fit:contain'), expect: { control: true } },
  // A 200px file stretched over a 400px box: 2x at DPR 1, 3.3x on the DPR 2 phone.
  { id: 'image-low-res-upscaled-bad', scanner: 'image-frame', html: paintedImage('<img data-paint="200x100" alt="Sofa">'), expect: { rules: ['image-low-res'], critical: ['image-low-res'] } },
  { id: 'image-low-res-sharp-good', scanner: 'image-frame', html: paintedImage('<img data-paint="800x400" alt="Sofa">'), expect: { control: true } },
  // The S2 Archi Studio search card: a 160x120 `_compact` file covering a 215x286 box (2.38x).
  { id: 'image-low-res-cover-card-bad', scanner: 'image-frame', html: paintedImage('<img data-paint="160x120" alt="Quán cà phê" style="width:215px;height:286px;object-fit:cover">'), expect: { rules: ['image-low-res', 'image-crop'], critical: ['image-low-res'] } },
  // naturalWidth of a 2x candidate is half its file: the 400px file fills the 400px box at DPR 1.
  { id: 'image-low-res-srcset-density', scanner: 'image-frame', html: paintedImage('<img data-paint-srcset="400x200 2x" alt="Sofa">'), expect: { rules: ['image-low-res'], viewports: ['mobile'], absentBy: { desktop: ['image-low-res'] } } },
  {
    // A lazy loader's 40x20 stand-in and a native lazy image that never loads are pending, not blurry.
    id: 'image-low-res-lazy-pending-good',
    scanner: 'image-frame',
    html: paintedImage('<img class="lazyload" data-paint="40x20" data-src="https://example.invalid/sofa_2048x2048.jpg" alt="Sofa"><img loading="lazy" src="https://example.invalid/sofa.jpg" alt="Ghế" style="width:400px;height:200px">'),
    expect: { control: true },
  },
  { id: 'registry-rules-unmeasured-without-thresholds', html: kit('min-font-size-bad'), expect: { absent: ['font-below-min', 'title-scale', 'input-height-band'], measuredRules: ['contrast-low'], unmeasuredRules: ['font-below-min', 'control-height-band', 'wrapped-label', 'icon-stroke-mismatch', 'overlay-fit', 'title-scale', 'input-height-band'] } },
  { id: 'registry-rules-measured-with-thresholds', thresholds: true, html: kit('page-good'), expect: { control: true, measuredRules: ['contrast-low', 'font-below-min', 'control-height-band', 'wrapped-label', 'icon-stroke-mismatch', 'overlay-fit', 'title-scale', 'input-height-band'] } },
  {
    id: 'untranslated-form-error-vi-bad',
    html: page(`<form><ul class="errors"><li><strong>Email</strong> can't be blank.</li></ul></form>`),
    expect: { rules: ['untranslated-form-error'], measuredRules: ['untranslated-form-error'] },
  },
  {
    id: 'untranslated-form-error-locale-fallback-bad',
    html: page('<p>Đăng ký tài khoản</p><div role="alert">Password can’t be blank.</div>').replace(' lang="vi"', ''),
    expect: { rules: ['untranslated-form-error'] },
  },
  {
    id: 'untranslated-form-error-non-vi-good',
    html: page(`<form><p class="errors">Name can't be blank.</p></form>`).replace('lang="vi"', 'lang="en"'),
    expect: { absent: ['untranslated-form-error'] },
  },
  {
    id: 'untranslated-form-error-prose-and-hidden-good',
    html: page(`<article>The text can't be blank.</article>
      <form><p>Không được bỏ trống email.</p><p lang="en">Password is invalid.</p>
        <code>Email can't be blank.</code><span hidden>Address can't be blank.</span>
        <span style="color:transparent">Name can't be blank.</span>
        <span aria-hidden="true">Name can't be blank.</span></form>
      <div class="preview-bar" role="alert">Email has already been taken.</div>`),
    expect: { absent: ['untranslated-form-error'] },
  },
  {
    id: 'broken-interpolated-copy-measurement-bad',
    html: page('<p>Cỡ nhẫn (đo  )</p>'),
    expect: { rules: ['broken-interpolated-copy'], measuredRules: ['broken-interpolated-copy'] },
  },
  {
    id: 'broken-interpolated-copy-range-bad',
    html: page('<section id="drawer"><p>Giao hàng 4–  (ngày làm việc)</p></section>'),
    scanOptions: { scopeSelector: '#drawer' },
    expect: { rules: ['broken-interpolated-copy'] },
  },
  {
    id: 'broken-interpolated-copy-complete-and-code-good',
    html: page(`<p>Cỡ 4–6 (đo  14 mm)</p><p>4–<strong>6</strong> (ngày)</p>
      <p>4 - (2 + 1)</p><p>Giao hàng  miễn phí</p><code>(đo  )</code>
      <p hidden>4–  (</p><p class="preview-bar">(đo  )</p>`),
    expect: { absent: ['broken-interpolated-copy'] },
  },
  {
    id: 'select-arrow-collision-native-bad',
    html: page('<select><option>XS</option><option selected label="Kích thước rất lớn">XL</option></select>',
      'select{width:92px;height:40px;padding:0 2px;font:16px Arial}'),
    expect: { rules: ['select-arrow-collision'], measuredRules: ['select-arrow-collision'] },
  },
  {
    id: 'select-arrow-collision-background-bad',
    html: page('<select><option>Giao hàng nhanh</option></select>',
      `select{appearance:none;width:135px;height:40px;padding:0 4px;font:16px Arial;background:url(${IMG}) right 8px center/16px 12px no-repeat}`),
    expect: { rules: ['select-arrow-collision'] },
  },
  {
    id: 'select-arrow-collision-good',
    html: page(`<select><option>XS</option><option>Tùy chọn dài hơn không được chọn</option></select>
      <select style="width:260px"><option>Giao hàng nhanh</option></select>
      <select multiple><option selected>Không có mũi tên</option></select>
      <select size="3"><option selected>Không có mũi tên</option></select>
      <select style="appearance:none"><option>Không có mũi tên</option></select>
      <select style="padding-right:32px;text-overflow:ellipsis"><option>Đã chừa khoảng trống</option></select>
      <select hidden><option>Tùy chọn dài đã ẩn</option></select>`,
    'select{display:block;width:72px;height:40px;padding:0 2px;font:16px Arial}select[hidden]{display:none}'),
    expect: { absent: ['select-arrow-collision'] },
  },
  {
    // The cart-drawer subtotal row reported on 01/12/2026: the label cell is squeezed narrower
    // than the two words it holds while the price cell stays wide.
    id: 'squeezed-text-cart-subtotal-bad',
    html: page(
      '<main style="padding:24px">' +
        '<div style="width:400px;border:1px solid #ddd;padding:16px">' +
          '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">' +
            '<span style="display:inline-block;width:46px;flex:none;font-weight:700;font-size:15px">Tạm tính</span>' +
            '<span style="flex:1;font-size:13px;color:#555">(Giá tạm tính, báo giá thiết kế chính thức sau khảo sát)</span>' +
            '<strong style="flex:none;font-size:16px">25,000,000₫</strong>' +
          '</div>' +
        '</div>' +
      '</main>',
    ),
    expect: { rules: ['squeezed-text'] },
  },
  {
    id: 'squeezed-text-cart-subtotal-good',
    html: page(
      '<main style="padding:24px">' +
        '<div style="width:400px;border:1px solid #ddd;padding:16px">' +
          '<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">' +
            '<span style="display:inline-block;flex:none;font-weight:700;font-size:15px">Tạm tính</span>' +
            '<span style="flex:1;font-size:13px;color:#555">(Giá tạm tính, báo giá thiết kế chính thức sau khảo sát)</span>' +
            '<strong style="flex:none;font-size:16px">25,000,000₫</strong>' +
          '</div>' +
        '</div>' +
      '</main>',
    ),
    expect: { control: true },
  },
  {
    // Ordinary copy wrapping in a narrow column is not a defect: the natural width of a
    // paragraph exceeds the short-label cap, so it must never be reported.
    id: 'squeezed-text-paragraph-control',
    html: page('<main style="padding:24px"><div style="width:220px"><p style="font-size:14px">Phí vận chuyển và thuế được xác nhận tại bước thanh toán sau khi bạn nhập địa chỉ nhận hàng.</p></div></main>'),
    expect: { absent: ['squeezed-text'] },
  },
];
