@echo off
rem dstm — DST Moon launcher.
rem Boots dsh with the dst-moon profile; the profile carries OUR fork
rem (see VENDORED.md) aimed at a LOCAL model (llama.cpp, OpenAI-compatible).
rem Equivalent to: dsh --profile dst-moon <args>
rem   --resume: restore the session id written to %USERPROFILE%\.dst-moon\resume.txt
rem DST-Moon keeps its own state (%USERPROFILE%\.dst-moon) so it never shares
rem settings, history or session logs with a sibling fork (DST-Comet).
rem Prereq: dsh CLI on PATH (npm i -g @deepseek-ai/dsh), profile initialized
rem         with the DST-Moon fork (scripts\install-fork.bat).
setlocal
if not defined NODE_ENV set "NODE_ENV=production"
if not defined DSH_TUI_SESSION_ROOT set "DSH_TUI_SESSION_ROOT=%USERPROFILE%\.dst-moon\sessions"
rem Fork-isolation pin (same convention as the comet fork's launchers): the
rem TUI also reads DSH_TUI_STATE_DIR, so even if a rebase restores the
rem upstream ~/.dsh-tui default the state dir stays Moon-owned.
if not defined DSH_TUI_STATE_DIR set "DSH_TUI_STATE_DIR=%USERPROFILE%\.dst-moon"
rem Ask the local server which aliases it is serving (DSH_LLAMA_MODELS) and,
rem when it reports one, each model's real window (DSH_LLAMA_CTX) — the
rem Strata servers expose max_model_len/context_length, and both the 131k
rem and 262k bats serve the SAME model id, so only the live payload can tell
rem them apart. Then fill gaps from the rig's launchers: --alias + -c /
rem --ctx-size, or a Strata --config JSON (model_name + args --max-context).
rem Banner echo/rem lines are skipped (Bonsai's "raise -c to 65536" note is
rem not the launch). Empty (server down) -> profile fallback alias/window.
rem DSH_LLAMA_BATS_DIR overrides the rig default; missing dir -> no fallback.
set "DSH_LLAMA_MODELS="
set "DSH_LLAMA_CTX="
for /f "usebackq tokens=1,* delims==" %%i in (`node -e "const fs=require('node:fs'),p=require('node:path');const pairs=[];const seen=new Set();const add=(id,ctx)=>{const n=Number(ctx);if(!id||!Number.isInteger(n)||n<=0)return;const key=String(id).toLowerCase();if(seen.has(key))return;seen.add(key);pairs.push(String(id)+':'+n)};const unquote=s=>{if(s===undefined)return undefined;const q=String.fromCharCode(34);return s.charAt(0)===q&&s.charAt(s.length-1)===q?s.slice(1,-1):s};const scanBats=()=>{const dir=process.env.DSH_LLAMA_BATS_DIR||'C:/Code/Ai_Model';try{for(const f of fs.readdirSync(dir)){if(!/^start-.*\.bat$/i.test(f))continue;let raw;try{raw=fs.readFileSync(p.join(dir,f),'latin1')}catch(e){continue}const tk=raw.split(/\r?\n/).filter(line=>!/^\s*(?:@?echo|rem|title)\b/i.test(line)).join(' ').split(/\s+/).filter(Boolean);let id;let ctx;const ai=tk.indexOf('--alias');if(ai>=0)id=unquote(tk[ai+1]);let ci=tk.indexOf('--ctx-size');if(ci<0)ci=tk.indexOf('--max-context');if(ci<0)ci=tk.indexOf('-c');if(ci>=0)ctx=unquote(tk[ci+1]);if(ctx===undefined||!/^\d+$/.test(ctx))ctx=undefined;const fi=tk.findIndex(t=>t==='--config'||t.indexOf('--config=')===0);if(fi>=0){const path=tk[fi]==='--config'?unquote(tk[fi+1]):unquote(tk[fi].slice(9));if(path){try{const cfg=JSON.parse(fs.readFileSync(path,'utf8'));const args=Array.isArray(cfg.args)?cfg.args:[];const mi=args.indexOf('--max-context');const cc=mi>=0?args[mi+1]:(cfg.max_context??cfg.ctx??cfg.n_ctx);id=id||cfg.model_name||cfg.alias;if(ctx===undefined)ctx=cc}catch(e){}}}if(id!==undefined&&ctx!==undefined&&/^\d+$/.test(String(ctx)))add(id,ctx)}}catch(e){}};const print=models=>{const text='DSH_LLAMA_MODELS='+models.join('|')+'\nDSH_LLAMA_CTX='+pairs.join('|')+'\n';process.stdout.write(text,()=>process.exit(0))};const timer=setTimeout(()=>{scanBats();print([])},1500);fetch('http://127.0.0.1:8080/v1/models').then(r=>r.json()).then(j=>{clearTimeout(timer);const data=Array.isArray(j.data)?j.data:[];for(const m of data){if(!m||typeof m.id!=='string')continue;const window=[m.max_model_len,m.context_length,m.max_context_length,m.meta&&m.meta.n_ctx,m.limit&&m.limit.context].find(v=>Number.isInteger(v)&&v>0);if(window!==undefined)add(m.id,window)}scanBats();print(data.map(m=>m&&m.id).filter(Boolean))}).catch(()=>{clearTimeout(timer);scanBats();print([])})" 2^>nul`) do set "%%i=%%j"
set "WORKSPACE=%DSH_TUI_WORKSPACE%"
if "%WORKSPACE%"=="" set "WORKSPACE=%CD%"
cd /d "%WORKSPACE%"

where dsh >nul 2>nul
if errorlevel 1 (
  echo [dstm] dsh CLI not found. Install it first: npm install -g @deepseek-ai/dsh 1>&2
  exit /b 1
)

set "ARGS="
:parse
if "%~1"=="" goto :run
if /i "%~1"=="--resume" (
  if exist "%USERPROFILE%\.dst-moon\resume.txt" (
    set /p DSH_TUI_RESUME_SESSION=<"%USERPROFILE%\.dst-moon\resume.txt"
  )
) else (
  set "ARGS=%ARGS% "%~1""
)
shift
goto :parse

:run
rem `call` is load-bearing: without it, control transfers to the npm dsh.cmd
rem shim, whose own `endlocal` pops THIS batch's setlocal frame and restores
rem the pre-launcher environment — silently dropping DSH_LLAMA_MODELS,
rem DSH_LLAMA_CTX, DSH_TUI_STATE_DIR and DSH_TUI_SESSION_ROOT before dsh
rem starts (found 2026-12-05: the model row stayed on the fallback alias and
rem sessions landed in ~/.dsh/sessions despite the launcher pins).
call dsh --profile dst-moon %ARGS%
endlocal
