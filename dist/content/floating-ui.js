(function(){"use strict";const r={STOP_RECORDING:"STOP_RECORDING",PAUSE_RECORDING:"PAUSE_RECORDING",RESUME_RECORDING:"RESUME_RECORDING",GET_RECORDING_STATE:"GET_RECORDING_STATE",RECORDING_STATE:"RECORDING_STATE",PAUSE_TAB_MEDIA:"PAUSE_TAB_MEDIA",RESUME_TAB_MEDIA:"RESUME_TAB_MEDIA"},c={INACTIVE:"INACTIVE",RECORDING:"RECORDING",PAUSED:"PAUSED"};(()=>{if(window.__audioRecorder_floatingUIActive)return;window.__audioRecorder_floatingUIActive=!0;const I="atr-floating-root";let e=null,o=null,p=c.INACTIVE,g=0,s=null;const u=new Set;function R(){e=document.createElement("div"),e.id=I,Object.assign(e.style,{position:"fixed",bottom:"28px",right:"28px",zIndex:"2147483647",userSelect:"none",opacity:"0",transition:"opacity 0.35s cubic-bezier(0.4, 0, 0.2, 1)",pointerEvents:"none"});const t=document.createElement("div");t.style.pointerEvents="auto",e.appendChild(t),o=t.attachShadow({mode:"closed"});const n=document.createElement("style");n.textContent=`
      :host { all: initial; }

      .pill {
        display: flex;
        align-items: center;
        gap: 0;
        background: rgba(13, 17, 23, 0.88);
        backdrop-filter: blur(20px) saturate(180%);
        -webkit-backdrop-filter: blur(20px) saturate(180%);
        border: 1px solid rgba(255, 255, 255, 0.07);
        border-radius: 999px;
        padding: 0 4px 0 14px;
        height: 40px;
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5), 0 0 0 0.5px rgba(255,255,255,0.04);
        cursor: grab;
        transition: border-color 0.2s, box-shadow 0.2s;
        white-space: nowrap;
        font-family: -apple-system, 'Inter', 'SF Pro Display', system-ui, sans-serif;
      }

      .pill:active { cursor: grabbing; }

      .pill:hover {
        border-color: rgba(0, 242, 254, 0.25);
        box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5), 0 0 12px rgba(0, 242, 254, 0.08);
      }

      .dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #f85149;
        flex-shrink: 0;
        transition: background 0.3s;
      }

      .recording .dot {
        background: #3fb950;
        animation: pulse 1.6s ease infinite;
      }

      .paused .dot {
        background: #e3b341;
        animation: pulse 2.5s ease infinite;
      }

      @keyframes pulse {
        0%, 100% { transform: scale(0.8); opacity: 0.7; }
        50% { transform: scale(1.2); opacity: 1; }
      }

      .timer {
        font-family: 'SF Mono', 'Fira Code', 'JetBrains Mono', monospace;
        font-size: 13px;
        font-weight: 600;
        font-variant-numeric: tabular-nums;
        color: rgba(230, 237, 243, 0.9);
        letter-spacing: 0.02em;
        min-width: 60px;
        margin-left: 9px;
      }

      .sep {
        width: 1px;
        height: 18px;
        background: rgba(255, 255, 255, 0.07);
        margin: 0 6px;
        flex-shrink: 0;
      }

      .btn {
        width: 32px;
        height: 32px;
        border-radius: 50%;
        border: none;
        background: transparent;
        color: rgba(230, 237, 243, 0.7);
        display: flex;
        align-items: center;
        justify-content: center;
        cursor: pointer;
        transition: all 0.15s ease;
        font-size: 13px;
        flex-shrink: 0;
        outline: none;
      }

      .btn:hover {
        background: rgba(255, 255, 255, 0.08);
        color: rgba(230, 237, 243, 1);
      }

      .btn:active {
        background: rgba(255, 255, 255, 0.04);
        transform: scale(0.92);
      }

      .btn-stop:hover {
        background: rgba(248, 81, 73, 0.18);
        color: #f85149;
      }
    `;const i=`
      <div class="pill" id="pill">
        <div class="dot"></div>
        <div class="timer" id="timer">00:00:00</div>
        <div class="sep"></div>
        <button class="btn" id="pauseResumeBtn" title="Pause / Resume">⏸</button>
        <button class="btn btn-stop" id="stopBtn" title="Stop & Save">⏹</button>
      </div>
    `;o.appendChild(n);const a=document.createElement("div");a.innerHTML=i,o.appendChild(a),document.body.appendChild(e),requestAnimationFrame(()=>{e.style.opacity="1"}),y(),T()}function y(){let t=!1,n=0,i=0,a=0,m=0;const E=o.getElementById("pill");E.addEventListener("mousedown",l=>{if(l.target.closest(".btn"))return;t=!0,n=l.clientX,i=l.clientY;const d=e.getBoundingClientRect();a=d.left,m=d.top,E.style.cursor="grabbing",l.preventDefault()}),window.addEventListener("mousemove",l=>{if(!t)return;e.style.bottom="auto",e.style.right="auto";let d=a+(l.clientX-n),h=m+(l.clientY-i);d=Math.max(8,Math.min(d,window.innerWidth-e.offsetWidth-8)),h=Math.max(8,Math.min(h,window.innerHeight-e.offsetHeight-8)),e.style.left=`${d}px`,e.style.top=`${h}px`}),window.addEventListener("mouseup",()=>{t&&(t=!1,E.style.cursor="grab")})}function T(){o.getElementById("pauseResumeBtn").addEventListener("click",()=>{const t=p===c.RECORDING?r.PAUSE_RECORDING:r.RESUME_RECORDING;chrome.runtime.sendMessage({type:t,target:"background"})}),o.getElementById("stopBtn").addEventListener("click",()=>{chrome.runtime.sendMessage({type:r.STOP_RECORDING,target:"background"})}),window.addEventListener("beforeunload",b)}function x(t){const n=Math.floor(t/1e3),i=Math.floor(n/3600),a=Math.floor(n%3600/60),m=n%60;return[i,a,m].map(E=>String(E).padStart(2,"0")).join(":")}function _(){const t=o.getElementById("timer");t&&(t.textContent=x(g>0?Date.now()-g:0))}function f(t,n){p=t;const i=o.getElementById("pill"),a=o.getElementById("pauseResumeBtn");i.classList.remove("recording","paused"),p===c.RECORDING?(i.classList.add("recording"),a.textContent="⏸",n?.startTime&&(g=n.startTime),s||(s=setInterval(_,500))):p===c.PAUSED?(i.classList.add("paused"),a.textContent="▶",clearInterval(s),s=null):p===c.INACTIVE&&b()}function A(){u.clear(),document.querySelectorAll("video, audio").forEach(t=>{t.paused||(t.pause(),u.add(t))})}function S(){u.forEach(t=>t.play().catch(()=>{})),u.clear()}function b(){s&&(clearInterval(s),s=null),u.clear(),e&&(e.style.opacity="0",setTimeout(()=>{e?.remove()},350),e=null),window.__audioRecorder_floatingUIActive=!1}R(),chrome.runtime.sendMessage({type:r.GET_RECORDING_STATE},t=>{if(t&&t.state!==c.INACTIVE)try{chrome.storage.session.get(["recordingStartTime"],n=>{f(t.state,{startTime:n?.recordingStartTime||0})})}catch{f(t.state,{startTime:0})}}),chrome.runtime.onMessage.addListener(t=>{t.type===r.RECORDING_STATE&&f(t.state,{startTime:t.startTime}),t.type==="CLEANUP_FLOATING_UI"&&b(),t.type===r.PAUSE_TAB_MEDIA&&A(),t.type===r.RESUME_TAB_MEDIA&&S()})})()})();
