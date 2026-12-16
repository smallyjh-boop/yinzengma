/**
 * 动作回放服务：把 captcha-kit 产出的操作计划在真实页面上执行（CDP Input 域）。
 *
 * 为什么要单独一个端点：
 *   /ck/fetch 每次都新建连接、抓完就断开（页面留在浏览器里，Cookie 留在 profile 里），
 *   而"求解 → 回放"必须落在同一个页面上，否则滑块的把手位置和页面状态都对不上。
 *   所以 /ck/act 连到当前 page target 上直接操作，不再导航。
 *
 * 坐标：plan 在「验证码原图像素」空间，这里用 anchor 元素的实际渲染框做线性换算。
 * 拖动以把手元素的中心为起点，按轨迹增量走 —— 站点校验相对位移，绝对坐标会偏。
 */
import { listTargets, CdpConnection } from './cdp.ts';
import { replayPlan, type KitPlanLike, type ReplayReport } from './plan.ts';

export interface ActInput {
  /** 操作计划（captcha-kit 的 plan 原样传） */
  plan: KitPlanLike;
  /** 把手/转盘/验证码图的选择器 */
  anchor: string;
  /** 渲染像素 / 原图像素；不传则用 anchorRect.width / plan.raw.originalWidth 自动算 */
  scale?: number;
  /** 相邻两点之间的最小间隔（毫秒），防止轨道被浏览器合并成一步 */
  minStepMs?: number;
  /** 执行前的等待，给页面留出渲染/动画时间 */
  settleMs?: number;
  /** 执行后截图验证（base64 PNG） */
  screenshot?: boolean;
  timeoutMs?: number;
}

export interface ActOutput extends ReplayReport {
  screenshot?: string;
  url?: string;
}

export async function actOnPage(endpoint: string, input: ActInput): Promise<ActOutput> {
  const targets = await listTargets(endpoint);
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target available');
  if (!input.plan || !Array.isArray(input.plan.steps) || input.plan.steps.length === 0) {
    throw new Error('plan.steps 为空');
  }
  if (!input.anchor) throw new Error('anchor 选择器必填');

  const conn = await CdpConnection.connect(page.webSocketDebuggerUrl, 10_000);
  try {
    await conn.send('Runtime.enable');
    await conn.send('Page.enable');
    if (input.settleMs) await sleep(input.settleMs);

    const report = await replayPlan(conn, input.plan, { selector: input.anchor, scale: input.scale });

    let screenshot: string | undefined;
    if (input.screenshot) {
      const shot = await conn.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }).catch(() => null);
      if (shot?.data) screenshot = shot.data;
    }
    const url = await conn
      .send('Runtime.evaluate', { expression: 'location.href', returnByValue: true })
      .then((r: any) => String(r?.result?.value ?? ''))
      .catch(() => '');
    return { ...report, screenshot, url };
  } finally {
    await conn.close();
  }
}

/**
 * 校验「滑块是否真的拖到位」——页面实现千差万别，这里只做通用信号：
 *   1) 页面是否出现成功标记（策略给的选择器）
 *   2) 元素是否位移（transform/left 变化）
 * 返回可判读的布尔值而不是猜。
 */
export async function verifySlide(endpoint: string, opts: {
  handleSelector: string;
  successSelector?: string;
  expectedPx?: number;
  /** 页面写状态文本的元素，默认 #status。校验失败时把它的内容带回，省去再开一次 CDP */
  statusSelector?: string;
}): Promise<{ ok: boolean; detail: string; movedPx?: number; successFound?: boolean; statusText?: string }> {
  const targets = await listTargets(endpoint);
  const page = targets.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target available');
  const conn = await CdpConnection.connect(page.webSocketDebuggerUrl, 10_000);
  try {
    const statusSel = opts.statusSelector ?? '#status';
    const expr = `(() => {
      const h = document.querySelector(${JSON.stringify(opts.handleSelector)});
      const r = h ? h.getBoundingClientRect() : null;
      const s = ${JSON.stringify(opts.successSelector ?? '')} ? document.querySelector(${JSON.stringify(opts.successSelector ?? '')}) : null;
      const st = document.querySelector(${JSON.stringify(statusSel)});
      return JSON.stringify({
        handleX: r ? r.left : null,
        success: Boolean(s),
        statusText: st ? String(st.textContent || '').slice(0, 200) : null,
      });
    })()`;
    const res = await conn.send('Runtime.evaluate', { expression: expr, returnByValue: true });
    const parsed = JSON.parse(String(res?.result?.value ?? '{}')) as {
      handleX: number | null;
      success: boolean;
      statusText: string | null;
    };
    const expected = opts.expectedPx ?? 0;
    const ok = parsed.success || (parsed.handleX !== null && expected > 0 && parsed.handleX >= expected - 4);
    return {
      ok,
      detail:
        'handleX=' + parsed.handleX + ' success=' + parsed.success + ' expected=' + expected +
        (parsed.statusText ? ' 页面状态="' + parsed.statusText + '"' : ''),
      movedPx: parsed.handleX ?? undefined,
      successFound: parsed.success,
      statusText: parsed.statusText ?? undefined,
    };
  } finally {
    await conn.close();
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
