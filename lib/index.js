// src/index.ts
import { execFile, execFileSync, spawn } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { join } from "node:path";
var PLUGIN_ID = "dsh-restart-button";
var isWindows = platform() === "win32";
var RESTART_DELAY_SECONDS = 3;
var LOG_PATH = join(tmpdir(), PLUGIN_ID + ".log");
function log(message) {
  try {
    appendFileSync(LOG_PATH, "[" + (/* @__PURE__ */ new Date()).toISOString() + "] " + message + "\n");
  } catch {
  }
}
function quotePs(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}
function quotePosix(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}
function launchParts() {
  return { execPath: process.execPath, args: process.argv.slice(1) };
}
function envSetupLines() {
  const lines = [];
  for (const [key, value] of Object.entries(process.env)) {
    if (value === void 0) continue;
    if (key === "ELECTRON_RUN_AS_NODE" || key === "NODE_OPTIONS" || key === "ELECTRON_NO_ATTACH_CONSOLE") continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    lines.push("Set-Item -LiteralPath " + quotePs("Env:" + key) + " -Value " + quotePs(value));
  lines.push(...psEnvRefreshLines());
  }
  return lines;
}
// 重新从注册表读一遍用户/系统环境变量，覆盖到 helper 的 Env: 上。
// 按钮重启常发生在用户刚改过环境变量之后，而旧快照里是旧值、新变量压根不存在，
// 所以必须在铺完快照之后再刷新；Path 单独合并，用户级排在机器级前面。
// 用 reg.exe 直接读注册表里的用户/系统环境变量（Node 侧），把结果变成字面量
// 写进 helper。为什么不交给 PowerShell 读：Set-Item -LiteralPath ('Env:' + $name)
// 这种拼出来的路径在 5.1 里会静默失败，而 helper 跑的正是 powershell.exe 5.1。
function readRegistryEnv() {
  const read = (key) => {
    const map = {};
    let text = "";
    try { text = execFileSync("reg", ["query", key], { encoding: "utf8", windowsHide: true }); } catch { return map; }
    for (const line of String(text).split(/\r?\n/)) {
      const m = line.match(/^\s{2,}([^\s]+)\s+(REG_[A-Z_]+)\s+(.*)$/);
      if (!m) continue;
      map[m[1]] = m[3];
    }
    return map;
  };
  return {
    machine: read("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
    user: read("HKCU\\Environment")
  };
}
function psEnvRefreshLines() {
  const lines = [];
  const { machine, user } = readRegistryEnv();
  for (const [key, value] of Object.entries(machine)) {
    if (key === "Path") continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    lines.push("Set-Item -LiteralPath " + quotePs("Env:" + key) + " -Value " + quotePs(value));
  }
  for (const [key, value] of Object.entries(user)) {
    if (key === "Path") continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    lines.push("Set-Item -LiteralPath " + quotePs("Env:" + key) + " -Value " + quotePs(value));
  }
  const pathParts = [user.Path, machine.Path].filter((v) => typeof v === "string" && v.length > 0);
  if (pathParts.length > 0) {
    lines.push("Set-Item -LiteralPath 'Env:Path' -Value " + quotePs(pathParts.join(";")));
  }
  return lines;
}
function writeWindowsHelper() {
  const { execPath, args } = launchParts();
  const invocation = "& " + quotePs(execPath) + args.map((a) => " " + quotePs(a)).join("");
  const lines = [
    '$ErrorActionPreference = "Continue"',
    "$log = " + quotePs(LOG_PATH),
    'Add-Content -LiteralPath $log -Value ("[" + (Get-Date).ToString("o") + "] helper started, waiting ' + RESTART_DELAY_SECONDS + 's")',
    "Start-Sleep -Seconds " + RESTART_DELAY_SECONDS,
    "Set-Location -LiteralPath " + quotePs(process.cwd()),
    ...envSetupLines(),
    'Add-Content -LiteralPath $log -Value ("env DSH_AGENTS_HOME=[" + $env:DSH_AGENTS_HOME + "] DSH_HOME=[" + $env:DSH_HOME + "]")',
    'Add-Content -LiteralPath $log -Value ("[" + (Get-Date).ToString("o") + "] helper launching dsh")',
    // The helper stays alive as the parent of the server, so its hidden
    // console is inherited and no window flashes.
    invocation,
    'Add-Content -LiteralPath $log -Value ("[" + (Get-Date).ToString("o") + "] dsh exited with code " + $LASTEXITCODE)'
  ];
  const helperPath = join(tmpdir(), PLUGIN_ID + "-relaunch.ps1");
  writeFileSync(helperPath, lines.join("\r\n") + "\r\n", "utf8");
  return helperPath;
}
function relaunchWindows(done) {
  let helperPath;
  try {
    helperPath = writeWindowsHelper();
  } catch (err) {
    log("could not write helper script, falling back: " + String(err));
    relaunchViaSpawnWindows();
    done();
    return;
  }
  const commandLine = 'powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + helperPath + '"';
  const psCommand = "Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = " + quotePs(commandLine) + " } | Select-Object -ExpandProperty ProcessId";
  execFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", psCommand],
    { encoding: "utf8", windowsHide: true, timeout: 2e4 },
    (err, stdout) => {
      const pid = String(stdout || "").trim();
      if (err || !pid) {
        log("WMI relaunch failed, falling back: " + String(err || "no process id"));
        try {
          relaunchViaSpawnWindows();
        } catch (fallbackErr) {
          log("fallback relaunch also failed: " + String(fallbackErr));
        }
      } else {
        log("relaunch via WMI succeeded: helper pid " + pid + " (" + helperPath + ")");
      }
      done();
    }
  );
}
function relaunchViaSpawnWindows() {
  const { execPath, args } = launchParts();
  const cmd = psEnvRefreshLines().join("; ") + "; " + "Start-Sleep -Seconds " + RESTART_DELAY_SECONDS + "; & " + quotePs(execPath) + args.map((a) => " " + quotePs(a)).join("");
  const child = spawn(
    "powershell.exe",
    ["-WindowStyle", "Hidden", "-NoProfile", "-Command", cmd],
    { detached: true, stdio: "ignore", windowsHide: true }
  );
  child.unref();
  log("relaunch via detached spawn (fallback), pid " + child.pid);
}
function relaunchPosix() {
  const { execPath, args } = launchParts();
  const cmd = "sleep " + RESTART_DELAY_SECONDS + "; exec " + quotePosix(execPath) + args.map((a) => " " + quotePosix(a)).join("");
  const child = spawn("sh", ["-c", cmd], { detached: true, stdio: "ignore" });
  child.unref();
  log("relaunch via detached sh, pid " + child.pid);
}
function relaunchDetached(done) {
  try {
    if (isWindows) {
      relaunchWindows(done);
      return;
    }
    relaunchPosix();
    done();
  } catch (err) {
    log("relaunch failed: " + String(err));
    console.error("[" + PLUGIN_ID + "] relaunch failed:", err);
    done();
  }
}
function sendJson(res, status, body) {
  try {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  } catch {
  }
}
function apply(ctx) {
  ctx.inject(["webServer"], (httpCtx) => {
    httpCtx.effect(() => {
      const routes = [
        { path: "/" + PLUGIN_ID + "/close", action: "close" },
        { path: "/" + PLUGIN_ID + "/restart", action: "restart" }
      ];
      const disposers = [];
      for (const route of routes) {
        const dispose = httpCtx.webServer.register({
          kind: "exact",
          path: route.path,
          handler: async (req, res) => {
            if (req.method !== "POST") {
              sendJson(res, 405, { ok: false, error: "method not allowed" });
              return;
            }
            try {
              if (route.action === "restart") {
                log("restart requested");
                let answered = false;
                const answer = () => {
                  if (answered) return;
                  answered = true;
                  sendJson(res, 200, { ok: true, action: "restart" });
                  setTimeout(() => process.exit(0), 300);
                };
                const guard = setTimeout(answer, 8e3);
                relaunchDetached(() => {
                  clearTimeout(guard);
                  answer();
                });
              } else {
                log("close requested");
                sendJson(res, 200, { ok: true, action: "close" });
                setTimeout(() => process.exit(0), 300);
              }
            } catch (err) {
              sendJson(res, 500, { ok: false, error: String(err) });
            }
          }
        });
        disposers.push(dispose);
      }
      return () => {
        for (const dispose of disposers) {
          if (typeof dispose === "function") dispose();
        }
      };
    });
  });
}
var name = PLUGIN_ID;
var inject = [];
export {
  apply,
  inject,
  name
};
//# sourceMappingURL=index.js.map
