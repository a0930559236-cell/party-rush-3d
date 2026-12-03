/** The overlay markup and the small pure helpers the UI renders with. */

export const SCREENS = [
  "title",
  "start",
  "player",
  "outfit",
  "records",
  "share",
  "courses",
  "settings",
  "lobby",
  "hud",
  "pause",
  "finish",
  "round",
  "error",
] as const
export type Screen = (typeof SCREENS)[number]

export class MissingElementError extends Error {
  constructor(selector: string) {
    super(`Required UI element is missing: ${selector}`)
    this.name = "MissingElementError"
  }
}

export function query<T extends Element>(root: ParentNode, selector: string): T {
  const element = root.querySelector<T>(selector)
  if (element === null) throw new MissingElementError(selector)
  return element
}

/** Stopwatch format used across the HUD and the results table. */
export const formatTime = (milliseconds: number): string => {
  const clamped = Math.max(0, milliseconds)
  const minutes = Math.floor(clamped / 60000)
  const seconds = Math.floor((clamped % 60000) / 1000)
  const millis = Math.floor(clamped % 1000)
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`
}

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;"
      case "<":
        return "&lt;"
      case ">":
        return "&gt;"
      case '"':
        return "&quot;"
      default:
        return "&#39;"
    }
  })

export const TEMPLATE = /* html */ `
<canvas id="stage" aria-label="Party Rush 3D 遊戲畫面"></canvas>

<section class="screen screen--title" data-screen="title">
  <div class="title">
    <h1 class="logo logo--title"><span class="logo__wobble">Party</span><span class="logo__rush">Rush</span><span class="logo__three">3D</span></h1>
    <p class="tagline title__tagline">跑、跳、飛撲，闖過障礙衝向終點！</p>
    <p class="title__prompt" id="title-prompt">點擊開始遊戲</p>
  </div>
  <p class="title__foot">開啟聲音遊玩更有趣　·　手機請轉成橫向</p>
</section>

<section class="screen screen--start" data-screen="start" hidden>
  <div class="panel panel--wide panel--menu">
    <h1 class="logo logo--small"><span class="logo__wobble">Party</span><span class="logo__rush">Rush</span><span class="logo__three">3D</span></h1>
    <div class="notice notice--tip" id="gpu-warning" hidden>
      <strong>電腦遊玩建議開啟瀏覽器的「圖形加速」</strong>
      <span>開啟後畫面會順很多。Edge 到 <code>edge://settings/system</code>、Chrome 到 <code>chrome://settings/system</code>，打開「可用時使用圖形加速」，再把瀏覽器完全關閉後重開。</span>
    </div>
    <h2 class="panel__title">選擇模式</h2>
    <div class="mode-list">
      <button type="button" class="mode-card mode-card--survival" data-mode="survival">
        <span class="mode-card__name">生存淘汰</span>
        <span class="mode-card__blurb">8 人連闖三關，每回合淘汰最後幾名，撐到最後的就是冠軍。</span>
        <span class="mode-card__rule">8 → 6 → 4 → 冠軍</span>
      </button>
      <button type="button" class="mode-card mode-card--race" data-mode="race">
        <span class="mode-card__name">競速闖關</span>
        <span class="mode-card__blurb">選一張關卡，和 7 名電腦對手比誰先到終點。</span>
        <span class="mode-card__rule">自選關卡</span>
      </button>
      <button type="button" class="mode-card mode-card--trial" data-mode="trial">
        <span class="mode-card__name">限時挑戰</span>
        <span class="mode-card__blurb">沒有對手，只跟時間比賽，依成績拿金、銀、銅牌。</span>
        <span class="mode-card__rule">挑戰金牌</span>
      </button>
      <button type="button" class="mode-card mode-card--online" data-mode="online" id="mode-online">
        <span class="mode-card__name">線上多人</span>
        <span class="mode-card__blurb">開房間或輸入房號，和朋友一起跑三關比積分。</span>
        <span class="mode-card__rule">2～8 人</span>
      </button>
    </div>
    <fieldset class="setting setting--rivals">
      <legend class="field__label">電腦對手強度（單人模式）</legend>
      <div class="segmented" id="rival-options">
        <button type="button" class="segmented__item" data-rivals="easy">輕鬆</button>
        <button type="button" class="segmented__item" data-rivals="mixed">標準</button>
        <button type="button" class="segmented__item" data-rivals="hard">激烈</button>
      </div>
    </fieldset>
    <div class="menu-row">
      <button id="open-outfit" class="btn btn--ghost btn--small" type="button">角色造型</button>
      <button id="open-records" class="btn btn--ghost btn--small" type="button">排行榜</button>
      <button id="open-share" class="btn btn--ghost btn--small" type="button">現場試玩</button>
      <button id="open-settings" class="btn btn--ghost btn--small" type="button">設定</button>
    </div>
    <p class="hint"><kbd>WASD</kbd> 移動 · <kbd>滑鼠</kbd> 轉視角 · <kbd>空白鍵</kbd> 跳躍 · <kbd>Shift</kbd> 飛撲 · <kbd>R</kbd> 回檢查點 · <kbd>Esc</kbd> 暫停</p>
  </div>
  <button id="sound-toggle" class="sound" type="button" aria-pressed="false">聲音：開</button>
</section>

<section class="screen screen--player" data-screen="player" hidden>
  <div class="panel">
    <p class="round-kicker" id="player-mode">競速闖關</p>
    <h2 class="panel__title" id="player-title">輸入你的名字</h2>
    <label class="field">
      <span class="field__label">玩家名稱</span>
      <input id="name-input" class="field__input" maxlength="16" placeholder="玩家" autocomplete="off" />
    </label>
    <div class="actions" id="solo-actions">
      <button id="play-solo" class="btn btn--primary" type="button">開始比賽</button>
    </div>
    <div class="player-online" id="online-actions" hidden>
      <div class="actions">
        <button id="play-online" class="btn btn--primary" type="button">開房間</button>
      </div>
      <p class="player-online__or">或加入朋友的房間</p>
      <label class="field field--inline" id="room-field">
        <span class="field__label">房號</span>
        <input id="room-input" class="field__input field__input--code" maxlength="4" placeholder="請輸入 4 位數字房號" inputmode="numeric" pattern="[0-9]{4}" autocomplete="off" />
        <button id="join-room" class="btn btn--secondary" type="button">加入房間</button>
      </label>
    </div>
    <div class="actions actions--end">
      <button id="player-outfit" class="btn btn--ghost btn--small" type="button">角色造型</button>
      <button id="player-back" class="btn btn--ghost" type="button">返回</button>
    </div>
  </div>
</section>

<section class="screen screen--outfit" data-screen="outfit" hidden>
  <div class="panel panel--wide">
    <h2 class="panel__title">角色造型</h2>
    <div class="outfit">
      <canvas id="outfit-preview" class="outfit__preview" aria-label="角色預覽"></canvas>
      <div class="outfit__options">
        <fieldset class="colors">
          <legend class="field__label">身體顏色</legend>
          <div id="color-row" class="colors__row"></div>
        </fieldset>
        <fieldset class="setting">
          <legend class="field__label">頭飾</legend>
          <div id="hat-row" class="chips"></div>
        </fieldset>
        <fieldset class="setting">
          <legend class="field__label">肚子圖案</legend>
          <div id="pattern-row" class="chips"></div>
        </fieldset>
      </div>
    </div>
    <div class="actions actions--end">
      <button id="outfit-done" class="btn btn--primary" type="button">完成</button>
    </div>
  </div>
</section>

<section class="screen screen--share" data-screen="share" hidden>
  <div class="share">
    <div class="share__code" id="share-code" aria-label="遊戲網址的 QR code"></div>
    <div class="share__info">
      <h2 class="share__title">現場試玩</h2>
      <p class="share__url" id="share-url"></p>
      <ol class="share__steps">
        <li>用手機相機掃描 QR code，不用安裝</li>
        <li>手機轉成橫向：左邊拖曳移動，右下角跳躍、飛撲</li>
        <li>筆電也可以：WASD 移動，滑鼠轉視角</li>
      </ol>
      <button id="share-back" class="btn btn--ghost" type="button">返回（Esc）</button>
    </div>
  </div>
</section>

<section class="screen screen--records" data-screen="records" hidden>
  <div class="panel panel--wide">
    <h2 class="panel__title">排行榜</h2>
    <p class="records__wins" id="records-wins"></p>
    <div class="tabs" id="records-tabs" role="tablist"></div>
    <p class="records__medal" id="records-medal"></p>
    <ol id="records-list" class="results"></ol>
    <p class="panel__hint" id="records-empty" hidden>這張關卡還沒有紀錄，去跑一次吧！</p>
    <div class="actions actions--end">
      <button id="records-back" class="btn btn--ghost" type="button">返回</button>
    </div>
  </div>
</section>

<section class="screen screen--courses" data-screen="courses" hidden>
  <div class="panel panel--wide">
    <h2 class="panel__title" id="courses-title">選擇關卡</h2>
    <div id="course-list" class="course-list"></div>
    <div class="actions actions--end">
      <button id="courses-back" class="btn btn--ghost" type="button">返回</button>
    </div>
  </div>
</section>

<section class="screen screen--settings" data-screen="settings" hidden>
  <div class="panel">
    <h2 class="panel__title">設定</h2>
    <label class="setting volume-setting" for="music-volume">
      <span class="field__label">背景音樂音量 <output id="music-volume-value" for="music-volume">25%</output></span>
      <input id="music-volume" type="range" min="0" max="100" step="1" value="25" />
    </label>
    <label class="setting volume-setting" for="sfx-volume">
      <span class="field__label">遊戲音效音量 <output id="sfx-volume-value" for="sfx-volume">100%</output></span>
      <input id="sfx-volume" type="range" min="0" max="100" step="1" value="100" />
    </label>
    <fieldset class="setting">
      <legend class="field__label">畫質</legend>
      <div class="segmented" id="quality-options">
        <button type="button" class="segmented__item" data-quality="auto">自動</button>
        <button type="button" class="segmented__item" data-quality="high">高</button>
        <button type="button" class="segmented__item" data-quality="medium">中</button>
        <button type="button" class="segmented__item" data-quality="low">低</button>
      </div>
      <p class="panel__hint" id="quality-note">畫面卡頓時請選「低」。自動：電腦用「中」，手機用「低」，太卡時會自動降一級。</p>
    </fieldset>
    <label class="toggle">
      <input type="checkbox" id="fps-toggle" />
      <span>在畫面左下角顯示幀數（FPS）</span>
    </label>
    <p class="panel__hint" id="gpu-name"></p>
    <div class="setting setting--danger">
      <button id="clear-records" class="btn btn--ghost btn--small" type="button">清除紀錄</button>
      <span class="panel__hint">清除排行榜、獎牌與奪冠次數（造型與設定會保留）。</span>
    </div>
    <div class="actions actions--end">
      <button id="settings-back" class="btn btn--primary" type="button">完成</button>
    </div>
  </div>
</section>

<section class="screen screen--lobby" data-screen="lobby" hidden>
  <div class="panel">
    <h2 class="panel__title">等待室</h2>
    <p class="roomcode">房號 <strong id="room-code">----</strong></p>
    <p class="panel__hint"><span id="party-role"></span> <span id="party-count"></span></p>
    <p class="panel__hint" id="party-hint">把房號告訴朋友。所有人準備後，房主開始比賽。</p>
    <fieldset class="party-settings" id="party-settings" hidden>
      <legend>多人三關積分賽</legend>
      <label>AI 數量 <select id="party-ai-count" aria-label="AI 數量"><option value="0">0 個</option></select></label>
      <p class="panel__hint" id="party-start-requirement">至少需要 2 名真人玩家才能開始比賽</p>
    </fieldset>
    <p class="panel__hint" id="party-scoreboard" hidden></p>
    <ul id="player-list" class="players"></ul>
    <div class="actions">
      <button id="ready-btn" class="btn btn--primary" type="button">我準備好了</button>
      <button id="party-start" class="btn btn--primary" type="button" hidden disabled>開始比賽</button>
      <button id="leave-btn" class="btn btn--ghost" type="button">離開</button>
      <button id="party-invite" class="btn btn--ghost" type="button" hidden>QR code</button>
    </div>
  </div>
</section>

<section class="screen screen--hud" data-screen="hud" hidden>
  <div class="hud">
    <div class="hud__timer" id="timer">00:00.000</div>
    <div class="hud__pips" id="pips" aria-label="檢查點"></div>
    <div class="hud__place" id="place"></div>
    <div class="hud__note" id="hud-note" hidden></div>
  </div>
  <div class="controls-hint" id="controls-hint"><kbd>WASD</kbd> 移動 <kbd>滑鼠</kbd> 轉視角 <kbd>空白鍵</kbd> 跳躍 <kbd>Shift</kbd> 飛撲 <kbd>R</kbd> 回檢查點 <kbd>Esc</kbd> 暫停</div>
  <div class="lock-hint" id="lock-hint" hidden>點一下畫面，用滑鼠轉視角</div>
  <div class="countdown" id="countdown" hidden></div>
  <div class="finish-countdown" id="party-finish-countdown" role="timer" aria-live="off" hidden>
    <span>剩餘</span><strong id="party-finish-seconds">10</strong><span>秒</span>
  </div>
  <div class="touch" id="touch" hidden>
    <div class="touch__stick" id="touch-stick" hidden><div class="touch__knob" id="touch-knob"></div></div>
    <p class="touch__help">左邊拖曳移動・右邊拖曳轉視角</p>
    <button class="touch__btn touch__btn--jump" id="touch-jump" type="button">跳</button>
    <button class="touch__btn touch__btn--dive" id="touch-dive" type="button">撲</button>
    <button class="touch__small touch__small--respawn" id="touch-respawn" type="button">回檢查點</button>
    <button class="touch__small touch__small--pause" id="touch-pause" type="button" aria-label="暫停">暫停</button>
    <p class="touch__rotate">把手機轉成橫向會比較好玩</p>
  </div>
</section>

<section class="screen screen--pause" data-screen="pause" hidden>
  <div class="panel panel--narrow">
    <h2 class="panel__title">暫停</h2>
    <div class="actions actions--stack">
      <button id="resume-btn" class="btn btn--primary" type="button">繼續</button>
      <button id="pause-restart-btn" class="btn btn--secondary" type="button">重新開始</button>
      <button id="pause-menu-btn" class="btn btn--ghost" type="button">回主選單</button>
    </div>
  </div>
</section>

<section class="screen screen--finish" data-screen="finish" hidden>
  <div class="panel panel--finish">
    <h2 class="panel__title" id="finish-title">抵達終點！</h2>
    <p class="medal" id="finish-medal" hidden></p>
    <p class="finish-time" id="finish-time">00:00.000</p>
    <p class="finish-note" id="finish-note"></p>
    <h3 class="results__title" id="results-title" hidden></h3>
    <ol id="results" class="results"></ol>
    <div class="actions">
      <button id="restart-btn" class="btn btn--primary" type="button">再玩一次</button>
      <button id="menu-btn" class="btn btn--ghost" type="button">回主選單</button>
    </div>
  </div>
</section>

<section class="screen screen--round" data-screen="round" hidden>
  <div class="panel panel--finish">
    <p class="round-kicker" id="round-kicker"></p>
    <h2 class="panel__title" id="round-title"></h2>
    <p class="finish-note" id="round-note"></p>
    <ol id="round-results" class="results results--round"></ol>
    <div class="actions">
      <button id="round-next" class="btn btn--primary" type="button">下一回合</button>
      <button id="round-retry" class="btn btn--secondary" type="button">重新挑戰</button>
      <button id="round-menu" class="btn btn--ghost" type="button">回主選單</button>
    </div>
  </div>
</section>

<section class="screen screen--error" data-screen="error" hidden>
  <div class="panel panel--error">
    <h2 class="panel__title">發生錯誤</h2>
    <p class="error-message" id="error-message"></p>
    <p class="panel__hint">遊戲已停止，避免在出錯的狀態下繼續執行。重新載入通常就能恢復。</p>
    <button id="error-reload" class="btn btn--primary" type="button">重新載入</button>
  </div>
</section>

<div class="fps" id="fps" hidden></div>
<div id="party-verification" hidden style="position:absolute;left:50%;top:25%;transform:translateX(-50%);z-index:100"></div>
<div id="party-bar" class="party-bar" hidden>
  <div class="party-bar__text"><strong id="party-round" hidden><span id="party-round-detail"></span><span class="party-round__compact"><span id="party-code-short"></span><span id="party-course-short"></span><span id="party-players-short"></span><span id="party-points-short"></span><span id="party-time-short"></span></span></strong>
  <div class="party-bar__notice">
  <span id="party-connection" role="status" aria-live="polite"></span>
  <strong id="party-finish-window" hidden></strong>
  </div></div><div class="party-bar__actions">
  <button id="party-cancel" class="btn btn--ghost btn--small" type="button" hidden>停止</button>
  <button id="party-close" class="btn btn--ghost btn--small" type="button" hidden>關閉房間</button>
  </div>
</div>
<div class="toast" id="toast" hidden></div>
<div class="banner" id="banner" hidden></div>
<div class="live" id="live" aria-live="polite"></div>
`
