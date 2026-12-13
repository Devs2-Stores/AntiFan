'use strict';

module.exports = (page) => {
  const base = 'main{padding:24px}button,.chip{box-sizing:border-box;font:16px/22px Arial;color:#fff;background:#0b253a;border:0;border-radius:5px;padding:0;min-height:38px;display:inline-flex;align-items:center;justify-content:center}';
  const inset = 'control-text-inset';
  const gap = 'control-label-gap';
  const example = (id, body, css, expect, scanOptions) => ({ id: 'control-text-' + id, html: page(`<main>${body}</main>`, base + css), expect, scanOptions });
  const pair = '<div class="pair"><button aria-pressed="true">Hàng ghép LTL</button><button aria-pressed="false">Nguyên xe FTL</button></div>';
  const row = '.pair{display:inline-flex;border:1px solid #555}.pair [aria-pressed=false]{background:transparent;color:#111}';
  const ok = { absent: [inset, gap], measuredRules: [inset, gap] };
  return [
    example('centred-active', '<button aria-pressed="true">Tất cả tuyến</button>', '', { rules: [inset], absent: [gap] }),
    example('segmented-both', pair, row, { rules: [inset, gap] }),
    example('segmented-reversed', pair, row + '.pair{flex-direction:row-reverse}', { rules: [inset, gap] }),
    example('gap-without-fill', '<div role="tablist"><button role="tab" aria-selected="true">Tra cước</button><button role="tab" aria-selected="false">Tra mã vận đơn</button></div>', 'button{background:none;color:#222;border-bottom:2px solid #333}', { rules: [gap], absent: [inset] }),
    example('no-padding-but-room', pair, row + 'button{width:150px}', ok),
    example('mobile-only', '<button><span>Mua <strong>ngay</strong></span></button>', '@media(min-width:768px){button{padding-inline:16px}}', { rules: [inset], viewports: ['mobile'], absentBy: { desktop: [inset] } }),
    example('desktop-only', pair, row + '@media(max-width:767px){button{flex:1}.pair{width:100%}}', { rules: [gap, inset], viewports: ['desktop'], absentBy: { mobile: [gap, inset] } }),
    example('rtl-one-border', '<a href="#" dir="rtl" class="chip">اختيار</a>', '.chip{color:#111;background:none;border:2px solid;padding:6px 1px 6px 18px}', { rules: [inset] }),
    example('effective-translation', '<button><span>Đăng ký</span></button>', 'button{padding-inline:15px}span{transform:translateX(15px);text-transform:uppercase}', { rules: [inset] }),
    example('vertical-clip', '<button>Nhận báo giá</button>', 'button{min-height:0;height:14px;padding-inline:16px;overflow:hidden;font-size:22px}', { rules: [inset] }),
    example('overlay-scope', '<button>Ở ngoài</button><aside><button>Đặt lịch</button></aside>', '', { rules: [inset] }, { scopeSelector: 'aside', skipFloating: true }),
    example('overlay-excludes-page', '<button>Ở ngoài</button><aside><button>Đặt lịch</button></aside>', 'aside button{padding-inline:12px}', ok, { scopeSelector: 'aside', skipFloating: true }),
    example('icons-and-hidden', '<button aria-label="Đóng">×</button><button style="display:none">Không đo</button><button style="padding:0 12px"><span class="sr">Tên dài mô tả đọc màn hình</span>Đặt hàng</button>', '.sr{position:absolute;overflow:hidden;clip:rect(0,0,0,0);width:1px;height:1px}', ok),
    example('links-and-underline', '<p>Đọc <a href="#a">chi tiết</a> hoặc <a href="#b">liên hệ</a>.</p><button>Đọc thêm</button>', 'button{background:#fff;color:#222;border-bottom:1px solid}', ok),
    example('wrapped-rows', '<div role="group"><button>Chọn một</button><button>Chọn hai</button></div>', 'button{display:flex;background:none;color:black}', ok),
    example('invisible-copy', '<a href="#main" style="position:absolute;top:-80px">Đi tới nội dung chính</a><p hidden>Liên hệ qua điện thoại 1900 0000</p><div aria-hidden="true">Đây là chữ không đọc</div>', '*{font-family:monospace}', { absent: ['mono-vi-label','placeholder-demo-data'] }),
    example('widget-over-whitespace', '<p><span>03</span></p><div id="float"></div>', 'p,span{display:block;width:260px;height:60px;margin:0}#float{position:fixed;top:25px;left:200px;width:44px;height:44px;background:red}', { absent: ['floating-widget-overlap'] }),
    example('widget-over-word', '<p><span>Thông tin giao hàng</span></p><div id="float"></div>', 'p,span{display:block;width:260px;height:60px;margin:0}#float{position:fixed;top:25px;left:45px;width:44px;height:44px;background:red}', { rules: ['floating-widget-overlap'] }),
    example('widget-over-interactive-child', '<a href="#buy" style="display:block;width:240px;height:52px"><span>Mua</span></a><div id="float"></div>', '#float{position:fixed;top:25px;left:175px;width:44px;height:44px;background:red}', { rules: ['floating-widget-overlap'] }),
    example('invalid-tab-state', '<div role="tablist"><button role="tab" aria-selected="true">Năm</button><button role="tab" aria-selected="true">Tháng</button></div>', 'button{padding:0 10px}', { rules: ['tab-state-conflict'] }),
    example('hidden-current-panel', '<div role="tablist"><button role="tab" aria-selected="true" aria-controls="week">Tuần</button><button role="tab" aria-selected="false">Tháng</button></div><div id="week" role="tabpanel" hidden>Tuần này</div>', 'button{padding:0 10px}', { rules: ['tab-state-conflict'] }),
    example('healthy-tabs', '<div role="tablist"><button role="tab" aria-selected="true" aria-controls="week">Tuần</button><button role="tab" tabindex="-1" aria-selected="false">Tháng</button></div><div id="week" role="tabpanel">Tuần này</div>', 'button{padding:0 10px}', { absent: ['tab-state-conflict', inset, gap] }),
    example('past-upcoming', '<article><span>Khai giảng kế tiếp</span><h3>Phân tích</h3><div>Ngày <strong>15/06/2001</strong></div></article>', '', { rules: ['past-upcoming-date'] }),
    example('historical-and-future', '<article>Đã diễn ra <time>01/05/2000</time></article><article>Sự kiện sắp tới: <time>20/12/2999</time></article><p hidden>Khai giảng kế tiếp 02/03/2002</p>', '', { absent: ['past-upcoming-date'] }),
  ];
};
