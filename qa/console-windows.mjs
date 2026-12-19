// Watches for console windows (classic console or Windows Terminal) that open while a QA run goes on. Nothing a QA run
// starts should open one, so any new window is a failure. Windows only; elsewhere it watches nothing.
const CLASSES = ["ConsoleWindowClass", "CASCADIA_HOSTING_WINDOW_CLASS"];
const SCRIPT = `
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class QaConsoleWindows {
	delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
	[DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
	[DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
	[DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
	[DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
	public static string Title(long h) {
		var text = new StringBuilder(512);
		GetWindowText(new IntPtr(h), text, 512);
		return text.ToString();
	}
	public static List<string> Visible(string[] classes) {
		var found = new List<string>();
		EnumWindows((h, l) => {
			if (!IsWindowVisible(h)) return true;
			var name = new StringBuilder(256);
			GetClassName(h, name, 256);
			if (Array.IndexOf(classes, name.ToString()) < 0) return true;
			uint pid;
			GetWindowThreadProcessId(h, out pid);
			found.Add(h.ToInt64() + " " + name + " " + pid);
			return true;
		}, IntPtr.Zero);
		return found;
	}
}
'@
$classes = @(${CLASSES.map((name) => `'${name}'`).join(",")})
$seen = @{}
foreach ($w in [QaConsoleWindows]::Visible($classes)) { $seen[$w] = $true }
[Console]::Out.WriteLine('READY')
[Console]::Out.Flush()
while ($true) {
	foreach ($w in [QaConsoleWindows]::Visible($classes)) {
		if ($seen.ContainsKey($w)) { continue }
		$seen[$w] = $true
		$owner = (Get-Process -Id ([int]($w.Split(' ')[2])) -ErrorAction SilentlyContinue).ProcessName
		# Who opened it: its title, and the processes started in the seconds before, with their parents.
		$since = (Get-Date).AddSeconds(-6)
		$recent = Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -gt $since } | ForEach-Object {
			$line = [string]$_.CommandLine
			'{0}<{1} {2} {3}' -f $_.ProcessId, $_.ParentProcessId, $_.Name, $line.Substring(0, [Math]::Min(160, $line.Length))
		}
		$detail = @{ at = (Get-Date).ToString('o'); title = [QaConsoleWindows]::Title([long]($w.Split(' ')[0])); recent = @($recent) } | ConvertTo-Json -Compress -Depth 3
		[Console]::Out.WriteLine("$w $owner $detail")
		[Console]::Out.Flush()
	}
	Start-Sleep -Milliseconds 200
}
`;

/** Starts watching; `stop()` ends the watcher and returns every console window that opened meanwhile. */
export async function watchConsoleWindows() {
	if (process.platform !== "win32") return { opened: [], stop: async () => [] };
	const encoded = Buffer.from(SCRIPT, "utf16le").toString("base64");
	const child = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded],
		{ stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true });
	const opened = [];
	const ready = Promise.withResolvers();
	void (async () => {
		let pending = "";
		for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
			pending += chunk;
			const lines = pending.split(/\r?\n/);
			pending = lines.pop();
			for (const line of lines.filter(Boolean)) {
				if (line === "READY") ready.resolve();
				else opened.push(line);
			}
		}
		ready.reject(new Error(`console window watcher ended: ${await new Response(child.stderr).text()}`));
	})();
	const timer = setTimeout(() => ready.reject(new Error("console window watcher did not start in 60 s")), 60_000);
	try {
		await ready.promise;
	} finally {
		clearTimeout(timer);
	}
	return {
		opened,
		async stop() {
			child.kill();
			await child.exited;
			return opened;
		},
	};
}
