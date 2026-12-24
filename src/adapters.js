/**
 * 8 家 AI 网页版适配器配置。
 *
 * 每家包含：
 *  - id / name：面板标识
 *  - url：入口地址
 *  - inputSelectors / sendSelectors：注入发送时按顺序尝试的 CSS 选择器，
 *    都找不到时回退到通用的「可见 textarea / contenteditable」探测。
 *  - responseSelectors：抓取最后一条 AI 回复时按顺序尝试的选择器。
 *  - resetBeforeSend（可选，默认 true）：每轮发送前先回 url 开新会话，
 *    避免上一轮问答留在模型上下文里；某站入口页会恢复旧会话时可设 false 退出。
 *
 * 各家网页改版后只需更新这里的对应条目，无需改其他代码。
 * 选择器均为尽力维护的猜测值，失效时请按 README 的方法更新。
 */
const ADAPTERS = [
  {
    id: 'qwen',
    name: '千问',
    // tongyi.com 已改版重定向到 qianwen.com（2026-08-24 CDP 实测）
    url: 'https://www.tongyi.com/',
    attach: { entry: ['[aria-label*="附件"]'], menuText: '上传文档', input: 'afterEntry' }, // 附件：+号→菜单「上传文档」
    inputSelectors: [
      '[data-slate-editor]',
      'textarea[placeholder*="输入"]',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button[aria-label="发送消息"]',
      'button[class*="send"]',
    ],
    // 2026-08-24 改版实测：答案渲染在 div.qk-markdown（qk-md-paragraph > span.qk-md-text），
    // 外层容器 .answer-common-card / .markdown-pc-special-class；问题气泡是
    // .question-text-card（类名含 question，会被 USER_BOX 启发式排除，专属选择器在前更稳）
    responseSelectors: [
      '.qk-markdown',
      '[class*="answer-common-card"]',
      '[class*="markdown"]',
      '[class*="answerContent"]',
      '[class*="message-content"]',
    ],
  },
  {
    id: 'doubao',
    name: '豆包',
    url: 'https://www.doubao.com/chat/',
    attach: { input: 'resident' }, // 附件：常驻文件框直塞（2026-09 E2E 实测）
    // 2026-08 改版：输入框 data-testid 移除（改 .semi-input-textarea），
    // 发送按钮类名不含 send（svg 带 send-msg-btn）；回复容器仍是 md-box-root
    inputSelectors: [
      'textarea.semi-input-textarea',
      'textarea[data-testid="chat_input_input"]',
      'textarea[placeholder*="发消息"]',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button:has([class*="send-msg-btn"])',
      '[class*="send-msg-btn"]',
      'button[data-testid="chat_input_send_button"]',
      'button[class*="send"]',
    ],
    responseSelectors: [
      '[class*="md-box-root"]',
      '[data-container-type="block-v2"]',
      '[data-streaming="false"]',
      '[class*="inner-item-"]',
      '[data-testid="message_text_content"]',
      '[class*="markdown"]',
    ],
  },
  {
    id: 'yuanbao',
    name: '元宝',
    url: 'https://yuanbao.tencent.com/chat',
    attach: { entry: ['svg[class*="extra"]'], menuText: '本地文件', input: 'afterEntry' }, // 附件：左下角+号→菜单「本地文件」
    inputSelectors: [
      '.ql-editor[contenteditable="true"]',
      '[contenteditable="true"]',
      'textarea',
    ],
    // 2026-08-27 校准（selector-check 抓到专属失效）：发送键是 div.SendButton_sendButton__*
    // （CSS Modules 稳定前缀，空输入时并列 disabled 态类），aria-label="发送"——
    // 旧 a[class*=send-btn]/button[class*=send] 全部失配，此前一直靠通用兜底 [aria-label*=发送] 命中
    sendSelectors: [
      '[aria-label="发送"]',
      '[class*="SendButton_sendButton"]',
      'a[class*="send-btn"]',
      'button[class*="send"]',
      '[class*="send__button"]',
    ],
    responseSelectors: [
      '[class*="markdown"]',
      '[class*="hyc-content"]',
    ],
  },
  {
    id: 'zhipu',
    name: '智谱',
    url: 'https://chatglm.cn/main/alltoolsdetail?lang=zh',
    attach: { input: 'resident' }, // 附件：3 个文件框，取无 accept 的那个直塞（chip 实测）
    // watchStop：深度思考阶段文本可能停顿，靠"停止生成"按钮可见性保持等待，
    // 避免把思考前奏当完整答案（2026-08 曾误判）
    watchStop: true,
    inputSelectors: [
      'textarea[placeholder]',
      '[contenteditable="true"]',
      'textarea',
    ],
    // 2026-08-27 实测：发送键是 div.enter.is-main-chat > .enter-icon-container（纸飞机
    // img.enter_icon），类名不含 send；不同页面状态下对回车的响应时灵时不灵（同一会话
    // 有时"内容仍在输入框"判发送失败），故显式配上发送键选择器走可信鼠标点击主路径
    sendSelectors: [
      '.enter.is-main-chat .enter-icon-container',
      '.enter.is-main-chat',
      '.enter-icon-container',
      'button[class*="send"]',
      '[class*="send" i]',
    ],
    // 2026-08：长答案被拆成多个 .markdown-body 块，且会自动生成脑图（svg 内节点标签）。
    // 只取"最后一块"会丢掉前面所有章节（曾只抓到 307 字的末节）；
    // 改抓整条答案容器 .answer-content-wrap，并剪掉脑图 svg 噪声。
    responseSelectors: [
      '.answer-content-wrap',
      '[class*="markdown"]',
      '[class*="prose"]',
      '[class*="message-content"]',
    ],
    pruneSelectors: ['svg'],
  },
  {
    id: 'wenxin',
    name: '文心',
    url: 'https://wenxin.baidu.com/',
    attach: { entry: ['[class*="ci-"] svg'], entryMinX: 600, menuText: '上传文件或图片', input: 'chooser' }, // 附件：回形针→菜单（2026-09-22 文案变更），chooser backendNodeId 直塞
    // staleMax 放宽：文心回复明显偏慢，连续两轮被默认 8 轮（约 24s）陈旧检测
    // 误判"未取到本轮回复"，实际稍后即交卷（2026-08 实测）
    staleMax: 20,
    inputSelectors: [
      'textarea[class*="input"]',
      'textarea',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      'button[class*="send"]',
      '[class*="send" i]',
      '[class*="submit" i]',
    ],
    responseSelectors: [
      '[class*="markdown"]',
      '[class*="answer" i]',
      '[class*="result" i]',
      '[class*="message-content"]',
    ],
  },
  {
    id: 'kimi',
    name: 'Kimi',
    url: 'https://www.kimi.com/',
    attach: { entry: ['.toolkit-trigger-btn'], input: 'afterEntry' }, // 附件：工具箱按钮唤出文件框（可信点击）
    // watchStop + staleMax 放宽：Kimi 常自动进联网研究，数分钟内页面无新回复文本，
    // 默认 8 轮陈旧检测会误杀（2026-08 曾把已答完的研究判成失败）
    watchStop: true,
    // 2026-12-07 实测：Kimi 新版生成中发送键容器为
    // div.send-button-container.disabled.stop（无 aria-label/data-testid，旧的
    // button[aria-label*=停止] 等选择器全部落空）。漏判会导致正文停顿约 12s 即
    // 被当成完整答案；复杂问题的「我先检索/分析，再……」前奏尤其容易中招。
    // 生成结束后类名回到 send-button-container.disabled（无 stop）。
    stopSelectors: ['.send-button-container.stop'],
    staleMax: 40,
    // reloadOnSendFail：Kimi 会话偶发损坏——内容已填进输入框但提交报错，
    // 手动刷新+重贴可恢复；发送失败时自动刷新页面重发一次（2026-08 超时根因）
    reloadOnSendFail: true,
    // 思考/工具调用块不是答案：抓取时整体排除（2026-08 曾把思考前奏当回复）
    pruneSelectors: ['.thinking-container', '[class*="toolcall-container"]'],
    maxAttachMB: 10, // 平台硬限制：单文件不可超 10MB（2026-10-17 实测拒收 14.9MB PDF）
    inputSelectors: [
      '[data-lexical-editor="true"]',
      '.chat-input-editor [contenteditable="true"]',
      '[contenteditable="true"]',
    ],
    sendSelectors: [
      '.send-button-container',
      '[class*="send-button"]',
      '[data-testid="chat-input-send-button"]',
      'button[class*="send"]',
    ],
    responseSelectors: [
      '.markdown-container',
      '[class*="markdown"]',
      '[class*="segment-content"]',
    ],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    url: 'https://chat.deepseek.com/',
    attach: { input: 'resident' }, // 附件：常驻隐藏文件框直塞（快速模式；深思考发送环节未验证）
    // 2026-08-17 实测：输入框无 id（#chat-input 失效），class 含稳定的 ds-scroll-area，
    // placeholder 为「给 DeepSeek 发送消息」；页面常驻隐藏 input[type=file]（accept 含 docx/md），
    // 附件可经 CDP DOM.setFileInputFiles 直塞，无需点击
    // 排除思考块：DeepSeek 深度思考内容容器真实类名为 ds-think-content
    // （2026-08-18 CDP 实测；[class*=thought]/[class*=thinking] 均不匹配）
    pruneSelectors: ['.ds-think-content'],
    inputSelectors: [
      'textarea.ds-scroll-area',
      'textarea[placeholder*="DeepSeek"]',
      'textarea#chat-input',
      'textarea',
    ],
    // 2026-08-18 改版后按钮类名不再含 send：发送键是主色实心圆形按钮
    // （ds-button--primary ds-button--filled），实测页面唯一
    sendSelectors: [
      'div[role="button"].ds-button--primary.ds-button--filled',
      'div[role="button"][class*="send"]',
      'button[class*="send"]',
    ],
    responseSelectors: [
      '[class*="markdown"]',
      '.ds-markdown',
      '[class*="message"] [class*="content"]',
    ],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    url: 'https://agent.minimaxi.com/',
    attach: { input: 'resident' }, // 附件：2 个无类型文件框直塞（chip 实测）
    // watchStop：联网搜索阶段回复区长期停留在"我先搜一下"前奏文本，
    // 靠停止按钮可见性保持等待，避免前奏被当答案（2026-08 曾误判）
    watchStop: true,
    // 2026-12-08：MiniMax 会在助手回复下方给出可点击的方案/澄清选项。
    // 检测到后不自动代选，立即提醒用户点选；轮询保持 generating，点选后继续抓后续回答。
    detectChoices: true,
    // 选项可能位于 assistant-segment-active 外层的 assistant-active-flow；
    // 只取包含最新回复的那个回复流，避免扫到历史消息或侧栏。
    choiceContainerSelectors: ['[data-testid="assistant-active-flow"]'],
    inputSelectors: [
      'textarea[placeholder]',
      '[contenteditable="true"]',
      'textarea',
    ],
    // 2026-08-27 改版实测：整体是 TipTap 富文本编辑器；发送键不是 <button>，
    // 而是 div[data-testid="send-button"][aria-label="发送消息"]（bg_interaction_primary_*），
    // 类名全是 Tailwind 原子类不含 send——旧 button[class*=send] 与全部通用兜底均不命中，
    // 只剩可信回车兜底而本站不认回车，导致“填进去了但永远发不出去”。
    sendSelectors: [
      '[data-testid="send-button"]',
      '[aria-label="发送消息"]',
      'button[class*="send"]',
      'button[class*="sendBtn"]',
    ],
    responseSelectors: [
      '[data-testid="assistant-segment-active"]',
      '[data-testid*="assistant"]',
      '[class*="matrix-markdown"]',
      '[class*="message-content"]',
      '[class*="markdown"]',
    ],
  },
  {
    id: 'mimo',
    name: 'MiMo',
    url: 'https://mimo.mi.com/studio/#/c',
    // MiMo 发送后会停在同一页面的 #/chat/<id>（hash 路由）。下轮回入口 #/c
    // 只是同文档 hash 跳转，不触发 dom-ready；交给 resetPanelPage 改用
    // loadURL 完成 + 输入框就绪探测，避免空等 45s 导致输入框长时间为空。
    hashRouteReset: true,
    attach: { input: 'resident' }, // 附件：常驻文件框直塞
    // 小米 MiMo（Xiaomi MiMo Studio）。2026-08-23 登录后实测校准：
    // - 需小米账号登录才能聊天。登录态会过期：页面加载后常先显示「立即登录」，
    //   此时点发送，站点会整页跳小米账号 SSO 再跳回工作室，问题随旧页面一起丢失
    //   （2026-12-24 录制复现，曾表现为「已发送」后空等 7 分钟）。sendToPanel 识别到
    //   页面被替换后，会在跳回的新页面上重新填值发送；小米账号凭据在 persist:mimo 分区保存；
    // - 输入框是无 id 的 textarea（Tailwind 类名无稳定标识），placeholder 随登录态变化；
    // - 旧版发送键可能没有稳定标识，靠输入区结构定位；2026-12 新版可优先使用
    //   aria-label="发送消息" / data-track-id="home_send_btn"；
    // - 回复渲染在 CSS Modules 容器 Markdown_markdown__*（含稳定前缀）；
    // - strictResponse：首页示例问题按钮类名含 message，通用兜底 [class*="message"]
    //   会在发送阶段误抓示例文本（2026-08-23 实测三轮均误判完成），故只用专属选择器；
    // - 剪掉思考折叠条 Collapsible_*（"已深度思考"标签及展开的推理文本不算答案）。
    strictResponse: true,
    // 2026-12-23 统信现场反馈 insertText 首选会导致 MiMo 输入框为空；
    // MiMo 普通 textarea 对原生 setter + input 事件响应正常（实测按钮由禁用变可用）。
    // 默认走原生填值，校验失败时 sendToPanel 会自动降级可信输入，两条路都保留。
    inputSelectors: [
      'textarea[placeholder]',
      'textarea',
    ],
    // 2026-09-07 站点更新：加号/工具键排在发送键之前（同容器结构）——
    // sendPickLast 取最后一个启用的匹配（纸飞机发送键在最右），避免点到加号弹文件框
    sendPickLast: true,
    // 输入框为空时不点发送：发送键禁用后，结构选择器的「取最后一个可用按钮」会落到
    // 旁边的上传键上（2026-12-24 实测，补点发送误点 home_media_upload_btn）。
    sendRequireInput: true,
    // 发送成功的判据追加「进入 #/chat/ 会话路由」：输入框清空但页面仍在首页，
    // 说明问题被站点丢弃，不能当成功（否则要空等到看门狗超时）。
    sentUrlPattern: '#/chat/',
    // 高置信度发送键单独成组，一旦命中就不混入翻译、上传等旧结构候选。
    sendPrioritySelectors: [
      'button[aria-label="发送消息"]',
      '[data-track-id="home_send_btn"]',
    ],
    sendSelectors: [
      // 保留旧结构选择器兼容仍未改版的客户端页面。
      'div:has(> div > textarea) button[type="button"]',
      'div:has(> div > textarea) button:last-child',
      'button[class*="send" i]',
      'button[class*="submit" i]',
    ],
    responseSelectors: [
      '[class*="Markdown_markdown__"]',
    ],
    pruneSelectors: ['[class*="Collapsible_" i]'],
  },
  {
    id: 'stepfun',
    name: 'StepFun',
    // 阶跃星辰 AI Studio（第 10 家，2026-09-20 新增；2026-09-22 首次 CDP 校准，
    // 2026-11-26 新版工作台改版后二次校准——responseSelectors 已按新 DOM 重标定；
    // 输入框 textarea、发送键 [aria-label*=发送] 改版后仍命中。用户已登录）
    url: 'https://studio.stepfun.com/',
    // 附件：常驻文件框直塞（2026-09-22 用户以阶跃为总结模型实测：docx 直塞上传+
    // 五段总结生成+抓取全链路通过）
    attach: { input: 'resident' },
    // 生成中有停止按钮，防"推理前奏停顿被当答案"（Step 会先输出英文分析前奏）
    watchStop: true,
    inputSelectors: [
      'textarea[placeholder]',
      '[contenteditable="true"]',
      'textarea',
    ],
    sendSelectors: [
      '[aria-label*="发送" i]',
      '[data-testid*="send" i]',
      'button[class*="send" i]',
      '[class*="send-btn" i]',
    ],
    responseSelectors: [
      // 2026-11-26 新版 AI Studio 工作台改版校准（旧 text-foreground+leading-relaxed
      // 已不存在，旧选择器全部 0 命中，曾致"回答完毕但抓取超时"）：
      // 回答容器 = text-foreground + KaTeX 处理类（Tailwind arbitrary，用户气泡没有
      // katex 类，为最稳特征）；第二级兜底靠 scrape"取最后一个最外层节点"跳过 user
      // 气泡（CDP 实测：katex 组合精确命中回答容器；裸 text-foreground 命中 user+回答）
      'div[class*="text-foreground"][class*="katex"]',
      'div[class*="text-foreground"]',
      '[class*="markdown"]',
      '[class*="message-content"]',
      '[class*="answer" i]',
      '[class*="assistant" i]',
    ],
  },
];

/**
 * 总结者：DeepSeek 网页版「第二账号」，专职生成圆桌总结。
 * 使用独立分区（persist:deepseek-sum），与参与广播的 deepseek 面板会话完全隔离，
 * 总结不会污染回答流程；选择器与上方 deepseek 条目保持同步维护。
 */
const SUMMARIZER = {
  id: 'deepseek-sum',
  name: 'DeepSeek·总结',
  url: 'https://chat.deepseek.com/',
  // 长总结生成慢：靠"停止生成"按钮可见性保持等待，避免提前判完成
  watchStop: true,
  // 排除思考/推理块：ds-think-content 为 DeepSeek 真实类名（2026-08-18 CDP 实测），
  // 其余为历史猜测值，不存在时不剪枝，无害
  pruneSelectors: ['.ds-think-content', '[class*="thought"]', '[class*="thinking"]'],
  // 附件上传按钮候选（备用）：2026-08-17 实测页面常驻隐藏 input[type=file]（accept 含 docx/md），
  // 正常走 CDP 直塞即可；仅当改版后直塞失败才按序点击这些候选把输入框展开出来
  uploadSelectors: [
    '[class*="attach" i]',
    '[aria-label*="附件" i]',
    '[aria-label*="upload" i]',
    '[data-testid*="attach" i]',
    '[class*="upload" i]',
    '[class*="clip" i]',
  ],
  inputSelectors: [
    'textarea.ds-scroll-area',
    'textarea[placeholder*="DeepSeek"]',
    'textarea#chat-input',
    'textarea',
  ],
  // 与 deepseek 条目同步：改版后发送键为主色实心圆形按钮，类名不含 send
  sendSelectors: [
    'div[role="button"].ds-button--primary.ds-button--filled',
    'div[role="button"][class*="send"]',
    'button[class*="send"]',
  ],
  responseSelectors: [
    '[class*="markdown"]',
    '.ds-markdown',
    '[class*="message"] [class*="content"]',
  ],
};

// Node 侧引用（主进程校验 /ask 的 sites 参数）；渲染层按浏览器脚本加载时此分支无害
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { ADAPTERS, SUMMARIZER };
}
