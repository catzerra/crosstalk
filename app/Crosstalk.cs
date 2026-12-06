// Crosstalk desktop app: a tray icon that starts the hub (node server.js) in the
// background, keeps it running, and opens the chat / admin panel in their own
// app window (Edge or Chrome in --app mode). Built by app\build.ps1 with the
// C# compiler that ships with Windows (.NET Framework 4), so C# 5 only.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Crosstalk")]
[assembly: System.Reflection.AssemblyProduct("Crosstalk")]
[assembly: System.Reflection.AssemblyVersion("1.1.0.0")]

static class Program
{
    // Names are per install folder, so two Crosstalk installs on one PC each run their own tray and hub.
    public static readonly string InstallId = MakeInstallId();
    static readonly string MutexName = "Local\\Crosstalk.Tray." + InstallId;
    public static readonly string ShowEventName = "Local\\Crosstalk.Tray." + InstallId + ".Show";
    public static readonly string RunValue = "Crosstalk-" + InstallId;

    // First 8 hex digits of SHA-1 of the lower-cased install folder (app\..). Setup.cs and uninstall.ps1 compute the same.
    static string MakeInstallId()
    {
        string root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), "..")).TrimEnd('\\');
        using (var sha = System.Security.Cryptography.SHA1.Create())
        {
            byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(root.ToLowerInvariant()));
            return BitConverter.ToString(h, 0, 4).Replace("-", "").ToLowerInvariant();
        }
    }

    [STAThread]
    static void Main(string[] args)
    {
        bool background = Array.IndexOf(args, "--background") >= 0;
        bool admin = Array.IndexOf(args, "--admin") >= 0;
        // After an update the old copy starts us with --wait <pid>: let it exit first.
        int w = Array.IndexOf(args, "--wait");
        if (w >= 0 && w + 1 < args.Length)
        {
            try { Process.GetProcessById(int.Parse(args[w + 1])).WaitForExit(15000); } catch { }
        }
        bool created;
        using (var mutex = new Mutex(true, MutexName, out created))
        {
            if (!created)
            {
                // Already running: ask the running copy to open its window.
                try
                {
                    EventWaitHandle ev = EventWaitHandle.OpenExisting(admin ? ShowEventName + ".Admin" : ShowEventName);
                    ev.Set();
                }
                catch { }
                return;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            // An update left a new tray app next to us: swap it in and hand over.
            if (Updates.SwapPendingExe(background ? "--background" : "")) return;
            Updates.CleanupOld();
            var app = new TrayApp(background, admin);
            Application.Run(app);
            GC.KeepAlive(mutex);
        }
    }
}

class TrayApp : ApplicationContext
{
    const int RestartCode = 75;
    const int UpdateCode = 77;    // restart, swapping in app\\Crosstalk.exe.new first
    string hubVersion = "";
    string notifiedVersion = "";
    ToolStripMenuItem checkUpdateItem, installUpdateItem;
    readonly string root;      // the crosstalk folder (parent of app\)
    readonly string logFile;
    readonly int port;
    readonly string token;
    readonly NotifyIcon tray;
    readonly SynchronizationContext ui;
    readonly ToolStripMenuItem startItem, stopItem, restartItem, autoStartItem, statusItem;
    Process hub;
    bool hubIsOurs;
    bool quitting;
    bool stopRequested;
    readonly List<DateTime> crashes = new List<DateTime>();
    StreamWriter log;
    readonly object logLock = new object();

    public TrayApp(bool background, bool admin)
    {
        ui = new WindowsFormsSynchronizationContext();
        SynchronizationContext.SetSynchronizationContext(ui);
        root = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(Application.ExecutablePath), ".."));
        Dictionary<string, string> env = ReadEnv(Path.Combine(root, ".env"));
        string p;
        port = env.TryGetValue("CROSSTALK_PORT", out p) ? ParseInt(p, 7777) : 7777;
        token = env.TryGetValue("CROSSTALK_TOKEN", out p) ? p : "";
        string dataDir = Path.Combine(root, "data");
        Directory.CreateDirectory(dataDir);
        logFile = Path.Combine(dataDir, "crosstalk.log");

        var menu = new ContextMenuStrip();
        statusItem = new ToolStripMenuItem("Starting...") { Enabled = false };
        menu.Items.Add(statusItem);
        menu.Items.Add(new ToolStripSeparator());
        var openItem = new ToolStripMenuItem("Open Crosstalk", null, delegate { OpenWindow("/"); });
        openItem.Font = new Font(openItem.Font, FontStyle.Bold);
        menu.Items.Add(openItem);
        menu.Items.Add(new ToolStripMenuItem("Admin panel", null, delegate { OpenWindow("/admin"); }));
        menu.Items.Add(new ToolStripMenuItem("Open in my browser", null, delegate { OpenInDefaultBrowser("/"); }));
        menu.Items.Add(new ToolStripSeparator());
        installUpdateItem = new ToolStripMenuItem("Install update", null, delegate { InstallUpdate(); }) { Visible = false };
        installUpdateItem.Font = new Font(installUpdateItem.Font, FontStyle.Bold);
        checkUpdateItem = new ToolStripMenuItem("Check for updates", null, delegate { CheckUpdates(true); });
        menu.Items.Add(installUpdateItem);
        menu.Items.Add(checkUpdateItem);
        menu.Items.Add(new ToolStripSeparator());
        startItem = new ToolStripMenuItem("Start hub", null, delegate { StartHub(true); });
        restartItem = new ToolStripMenuItem("Restart hub", null, delegate { RestartHub(); });
        stopItem = new ToolStripMenuItem("Stop hub", null, delegate { StopHub(); });
        menu.Items.Add(startItem);
        menu.Items.Add(restartItem);
        menu.Items.Add(stopItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("View log", null, delegate { ShellOpen(logFile); }));
        menu.Items.Add(new ToolStripMenuItem("Open Crosstalk folder", null, delegate { ShellOpen(root); }));
        autoStartItem = new ToolStripMenuItem("Start with Windows", null, delegate { ToggleAutoStart(); });
        autoStartItem.Checked = AutoStartEnabled();
        menu.Items.Add(autoStartItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Quit (stops the hub)", null, delegate { Quit(); }));
        menu.Opening += delegate { UpdateMenu(); };
        DarkMenu.Apply(menu);

        Icon icon;
        try { icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
        catch { icon = SystemIcons.Application; }
        tray = new NotifyIcon { Icon = icon, Text = "Crosstalk", ContextMenuStrip = menu, Visible = true };
        tray.MouseClick += delegate (object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenWindow("/"); };
        tray.BalloonTipClicked += delegate { if (balloonPath != null) OpenWindow(balloonPath); };

        ListenForShow(Program_ShowEvent(false), "/");
        ListenForShow(Program_ShowEvent(true), "/admin");

        new Thread(delegate ()
        {
            bool up = StartHub(false);
            if (up && !background) ui.Post(delegate { OpenWindow(admin ? "/admin" : "/"); }, null);
        }) { IsBackground = true }.Start();

        // Keep the tooltip / menu honest if the hub is started or stopped elsewhere.
        // (health is checked on a worker thread so the menu never waits on the network)
        var timer = new System.Windows.Forms.Timer { Interval = 4000 };
        timer.Tick += delegate { ThreadPool.QueueUserWorkItem(delegate { lastHealthy = Healthy(); ui.Post(delegate { UpdateMenu(); }, null); }); };
        timer.Start();

        // Look for published updates (the hub checks the signed feed; we just tell you).
        var upTimer = new System.Windows.Forms.Timer { Interval = 10 * 60 * 1000 };
        upTimer.Tick += delegate { ThreadPool.QueueUserWorkItem(delegate { CheckUpdates(false); }); };
        upTimer.Start();
        new Thread(delegate () { Thread.Sleep(90000); CheckUpdates(false); }) { IsBackground = true }.Start();
    }

    // ---------- updates ----------

    static string JsonField(string json, string field)
    {
        Match m = Regex.Match(json ?? "", "\"" + field + "\"\\s*:\\s*\"([^\"]*)\"");
        return m.Success ? m.Groups[1].Value : "";
    }

    void CheckUpdates(bool userAsked)
    {
        if (userAsked) new Thread(delegate () { DoCheck(true); }) { IsBackground = true }.Start();
        else DoCheck(false);
    }

    void DoCheck(bool userAsked)
    {
        string body = userAsked ? PostAdmin("update/check") : Get("/api/update");
        if (body == null)
        {
            if (userAsked) Balloon("Couldn't check for updates", "Open the admin panel's Updates tab for details.", ToolTipIcon.Warning, "/admin#updates");
            return;
        }
        if (userAsked) body = Get("/api/update") ?? body;
        string status = JsonField(body, "status");
        string latest = JsonField(body, "latest");
        bool avail = (status == "available" || status == "ready") && latest.Length > 0;
        ui.Post(delegate
        {
            installUpdateItem.Visible = avail;
            installUpdateItem.Text = "Install update v" + latest;
        }, null);
        if (avail && (userAsked || latest != notifiedVersion))
        {
            notifiedVersion = latest;
            Balloon("Crosstalk v" + latest + " is available", "Click to see what's new, or use Install update in the tray menu.", ToolTipIcon.Info, "/admin#updates");
        }
        else if (userAsked && status == "error") Balloon("Update check failed", JsonField(body, "error"), ToolTipIcon.Warning, "/admin#updates");
        else if (userAsked) Balloon("Crosstalk is up to date", hubVersion.Length > 0 ? "You're on v" + hubVersion + "." : "No newer version published.", ToolTipIcon.Info, null);
    }

    void InstallUpdate()
    {
        DialogResult ok = MessageBox.Show("Install " + installUpdateItem.Text.Replace("Install update ", "") + "? Crosstalk backs up the current files, installs the update and restarts the hub.", "Crosstalk update", MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
        if (ok != DialogResult.OK) return;
        SetStatus("Installing update...");
        new Thread(delegate ()
        {
            string r = PostAdmin("update/install", 300000);
            if (r == null) Balloon("Update failed", "See the admin panel's Updates tab.", ToolTipIcon.Error, "/admin#updates");
        }) { IsBackground = true }.Start();
    }

    string Get(string path)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(BaseUrl + path);
            req.Timeout = 5000;
            req.Proxy = null;
            if (token.Length > 0) req.Headers["Authorization"] = "Bearer " + token;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var r = new StreamReader(res.GetResponseStream()))
                return r.ReadToEnd();
        }
        catch { return null; }
    }

    // Swaps app\Crosstalk.exe.new in and starts it; this copy then quits (the hub has already exited).
    void RelaunchAfterUpdate()
    {
        quitting = true;
        string args = "--background --wait " + Process.GetCurrentProcess().Id;
        if (!Updates.Swap(args))
        {
            quitting = false;
            Log("[app] couldn't swap in the new Crosstalk.exe; restarting the hub with the current app");
            new Thread(delegate () { StartHub(false); }) { IsBackground = true }.Start();
            return;
        }
        Log("[app] updated Crosstalk.exe; handing over to the new copy");
        tray.Visible = false;
        lock (logLock) { if (log != null) log.Dispose(); log = null; }
        tray.Dispose();
        ExitThread();
    }

    static string Program_ShowEvent(bool admin) { return Program.ShowEventName + (admin ? ".Admin" : ""); }

    void ListenForShow(string name, string path)
    {
        var ev = new EventWaitHandle(false, EventResetMode.AutoReset, name);
        new Thread(delegate ()
        {
            while (true)
            {
                ev.WaitOne();
                if (Healthy() || StartHub(true)) ui.Post(delegate { OpenWindow(path); }, null);
            }
        }) { IsBackground = true }.Start();
    }

    // ---------- hub process ----------

    string BaseUrl { get { return "http://127.0.0.1:" + port; } }

    bool Healthy()
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(BaseUrl + "/health");
            req.Timeout = 1500;
            req.Proxy = null;
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var r = new StreamReader(res.GetResponseStream()))
            {
                string body = r.ReadToEnd();
                string v = JsonField(body, "version");
                if (v.Length > 0) hubVersion = v;
                return res.StatusCode == HttpStatusCode.OK && body.Contains("\"crosstalk\"");
            }
        }
        catch { return false; }
    }

    // Starts node server.js unless a hub already answers. Returns true once it is up.
    bool StartHub(bool notify)
    {
        if (Healthy())
        {
            Process h0 = hub;
            SetStatus(h0 != null && !h0.HasExited ? "Hub running on port " + port : "Hub running (started elsewhere)");
            return true;
        }
        lock (this)
        {
            if (hub != null && !hub.HasExited) return WaitHealthy(20);
            string node = FindNode();
            if (node == null)
            {
                Balloon("Node.js not found", "Install Node.js 20+ from nodejs.org, then start Crosstalk again.", ToolTipIcon.Error);
                SetStatus("Node.js not found");
                return false;
            }
            if (!File.Exists(Path.Combine(root, "node_modules", "@anthropic-ai", "sdk", "package.json")))
                Log("[app] node_modules looks incomplete; run `npm install` in " + root + " if bots fail.");
            var psi = new ProcessStartInfo(node, "server.js")
            {
                WorkingDirectory = root,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8,
            };
            psi.EnvironmentVariables["CROSSTALK_SUPERVISED"] = "1";
            psi.EnvironmentVariables["FORCE_COLOR"] = "0";
            Log("[app] starting hub: " + node + " server.js");
            SetStatus("Starting hub...");
            stopRequested = false;
            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            proc.OutputDataReceived += delegate (object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            proc.ErrorDataReceived += delegate (object s, DataReceivedEventArgs e) { if (e.Data != null) Log(e.Data); };
            proc.Exited += OnHubExited;
            try { proc.Start(); }
            catch (Exception ex)
            {
                Balloon("Couldn't start the hub", ex.Message, ToolTipIcon.Error);
                return false;
            }
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            hub = proc;
            hubIsOurs = true;
        }
        bool ok = WaitHealthy(20);
        if (ok) { SetStatus("Hub running on port " + port); if (notify) Balloon("Crosstalk is running", BaseUrl, ToolTipIcon.Info); }
        else if (hub != null && hub.HasExited) { /* OnHubExited reports it */ }
        else { SetStatus("Hub not answering"); Balloon("Hub isn't answering", "See View log in the tray menu.", ToolTipIcon.Warning); }
        return ok;
    }

    bool WaitHealthy(int seconds)
    {
        DateTime end = DateTime.Now.AddSeconds(seconds);
        while (DateTime.Now < end)
        {
            if (Healthy()) return true;
            Process h = hub;
            if (h != null && h.HasExited) return false;
            Thread.Sleep(250);
        }
        return false;
    }

    void OnHubExited(object sender, EventArgs e)
    {
        var proc = (Process)sender;
        int code = -1;
        try { code = proc.ExitCode; } catch { }
        Log("[app] hub exited with code " + code);
        if (hub == proc) hub = null;
        if (quitting) return;
        if (code == UpdateCode)
        {
            SetStatus("Updating...");
            if (Updates.PendingExe()) { ui.Post(delegate { RelaunchAfterUpdate(); }, null); return; }
            code = RestartCode;
        }
        if (code == RestartCode)
        {
            SetStatus("Restarting hub...");
            new Thread(delegate () { Thread.Sleep(400); StartHub(false); }) { IsBackground = true }.Start();
            return;
        }
        if (stopRequested || code == 0)
        {
            SetStatus("Hub stopped");
            Balloon("Crosstalk hub stopped", "Use Start hub in the tray menu to bring it back.", ToolTipIcon.Info);
            return;
        }
        // Crash: restart a few times, then give up and say so.
        crashes.Add(DateTime.Now);
        crashes.RemoveAll(delegate (DateTime t) { return (DateTime.Now - t).TotalSeconds > 60; });
        if (crashes.Count <= 3)
        {
            SetStatus("Hub crashed, restarting...");
            new Thread(delegate () { Thread.Sleep(1500); StartHub(false); }) { IsBackground = true }.Start();
        }
        else
        {
            SetStatus("Hub keeps crashing");
            Balloon("Crosstalk hub keeps crashing", "Check View log in the tray menu (code " + code + ").", ToolTipIcon.Error);
        }
    }

    // Asks the hub to shut down cleanly (it saves state first), then makes sure it's gone.
    void StopHub()
    {
        stopRequested = true;
        new Thread(delegate ()
        {
            PostAdmin("shutdown");
            Process h = hub;
            if (h != null && !h.WaitForExit(4000)) { try { h.Kill(); } catch { } }
            DateTime end = DateTime.Now.AddSeconds(4);
            while (Healthy() && DateTime.Now < end) Thread.Sleep(200);
            SetStatus(Healthy() ? "Hub still running" : "Hub stopped");
        }) { IsBackground = true }.Start();
    }

    void RestartHub()
    {
        new Thread(delegate ()
        {
            if (hub != null && !hub.HasExited) { PostAdmin("restart"); return; } // OnHubExited starts it again
            if (Healthy())
            {
                // Started elsewhere: stop it and start our own copy.
                stopRequested = true;
                PostAdmin("shutdown");
                DateTime end = DateTime.Now.AddSeconds(5);
                while (Healthy() && DateTime.Now < end) Thread.Sleep(200);
            }
            StartHub(true);
        }) { IsBackground = true }.Start();
    }

    string PostAdmin(string action) { return PostAdmin(action, 3000); }

    string PostAdmin(string action, int timeoutMs)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(BaseUrl + "/api/admin/" + action);
            req.Method = "POST";
            req.Proxy = null;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            req.ContentType = "application/json";
            if (token.Length > 0) req.Headers["Authorization"] = "Bearer " + token;
            byte[] body = Encoding.UTF8.GetBytes("{}");
            req.ContentLength = body.Length;
            using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
            using (var res = req.GetResponse())
            using (var r = new StreamReader(res.GetResponseStream()))
                return r.ReadToEnd();
        }
        catch (Exception ex) { Log("[app] " + action + " request failed: " + ex.Message); return null; }
    }

    void Quit()
    {
        quitting = true;
        tray.Visible = false;
        Process h = hub;
        if (h != null && hubIsOurs && !h.HasExited)
        {
            PostAdmin("shutdown");
            if (!h.WaitForExit(4000)) { try { h.Kill(); } catch { } }
        }
        lock (logLock) { if (log != null) log.Dispose(); log = null; }
        tray.Dispose();
        ExitThread();
    }

    // ---------- windows ----------

    string UrlFor(string path)
    {
        string hash = "";
        int h = path.IndexOf('#');
        if (h >= 0) { hash = path.Substring(h); path = path.Substring(0, h); }
        return BaseUrl + path + (token.Length > 0 ? "?token=" + Uri.EscapeDataString(token) : "") + hash;
    }

    // The Crosstalk desktop app (Electron, desktop\ in the repo), if it is installed for this user.
    static string DesktopApp()
    {
        string exe = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\crosstalk-app\CrosstalkDesktop.exe");
        return File.Exists(exe) ? exe : null;
    }

    void OpenWindow(string path)
    {
        // With the desktop app installed, "Open Crosstalk" opens your Crosstalk server in it (the chat
        // everyone shares) and hub pages (admin panel, ...) open in a window of it too: no browser.
        string desktop = DesktopApp();
        if (desktop != null)
        {
            string a = path == "/" ? "" : "--url \"" + UrlFor(path) + "\"";
            try { Process.Start(new ProcessStartInfo(desktop, a) { UseShellExecute = false }); return; } catch { }
        }
        string url = UrlFor(path);
        string browser = FindAppBrowser();
        if (browser == null) { OpenInDefaultBrowser(path); return; }
        string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Crosstalk", "BrowserProfile");
        Directory.CreateDirectory(profile);
        string args = "--app=\"" + url + "\" --user-data-dir=\"" + profile + "\" --window-size=1440,900 --no-first-run --no-default-browser-check --force-dark-mode";
        // Installed as an app (Settings > Appearance > Seamless window): open that instead, so the
        // window has no separate title bar and Crosstalk's own header carries the window buttons.
        string appId = InstalledAppId(profile);
        if (appId != null)
            args = "--user-data-dir=\"" + profile + "\" --profile-directory=Default --app-id=" + appId +
                " --app-launch-url-for-shortcuts-menu-item=\"" + url + "\" --no-first-run --no-default-browser-check --force-dark-mode";
        try { Process.Start(new ProcessStartInfo(browser, args) { UseShellExecute = false }); }
        catch { OpenInDefaultBrowser(path); }
    }

    // The id Edge/Chrome gave Crosstalk when it was installed as an app in its own browser profile,
    // or null. Chromium names it from the manifest id: SHA-256, first 16 bytes, hex digits as a-p.
    string InstalledAppId(string profile)
    {
        try
        {
            string dir = Path.Combine(profile, @"Default\Web Applications\Manifest Resources");
            if (!Directory.Exists(dir)) return null;
            string want;
            using (var sha = System.Security.Cryptography.SHA256.Create())
            {
                byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(BaseUrl + "/"));
                var sb = new StringBuilder();
                for (int i = 0; i < 16; i++) { sb.Append((char)('a' + (h[i] >> 4))); sb.Append((char)('a' + (h[i] & 15))); }
                want = sb.ToString();
            }
            if (Directory.Exists(Path.Combine(dir, want))) return want;
            // This profile is only used for Crosstalk, so a single installed app is ours.
            string[] ids = Directory.GetDirectories(dir);
            if (ids.Length == 1 && Regex.IsMatch(Path.GetFileName(ids[0]), "^[a-p]{32}$")) return Path.GetFileName(ids[0]);
        }
        catch { }
        return null;
    }

    void OpenInDefaultBrowser(string path)
    {
        ShellOpen(UrlFor(path));
    }

    static string FindAppBrowser()
    {
        string pf86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
        string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        string[] candidates = {
            Path.Combine(pf86, @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(pf, @"Microsoft\Edge\Application\msedge.exe"),
            Path.Combine(pf, @"Google\Chrome\Application\chrome.exe"),
            Path.Combine(pf86, @"Google\Chrome\Application\chrome.exe"),
            Path.Combine(local, @"Google\Chrome\Application\chrome.exe"),
        };
        foreach (string c in candidates) if (File.Exists(c)) return c;
        return null;
    }

    static string FindNode()
    {
        string path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (string dir in path.Split(';'))
        {
            try
            {
                string f = Path.Combine(dir.Trim().Trim('"'), "node.exe");
                if (dir.Trim().Length > 0 && File.Exists(f)) return f;
            }
            catch { }
        }
        string[] fallbacks = {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"),
        };
        foreach (string f in fallbacks) if (File.Exists(f)) return f;
        return null;
    }

    static void ShellOpen(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { }
    }

    // ---------- start with Windows ----------

    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    // Older versions used one "Crosstalk" value for every install; count it only when it points at this exe.
    static bool LegacyRun(RegistryKey k)
    {
        object v = k.GetValue("Crosstalk");
        return v != null && v.ToString().IndexOf(Application.ExecutablePath, StringComparison.OrdinalIgnoreCase) >= 0;
    }

    static bool AutoStartEnabled()
    {
        using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey))
            return k != null && (k.GetValue(Program.RunValue) != null || LegacyRun(k));
    }

    void ToggleAutoStart()
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (AutoStartEnabled()) { k.DeleteValue(Program.RunValue, false); if (LegacyRun(k)) k.DeleteValue("Crosstalk", false); }
            else k.SetValue(Program.RunValue, "\"" + Application.ExecutablePath + "\" --background");
        }
        autoStartItem.Checked = AutoStartEnabled();
    }

    // ---------- status, menu, log ----------

    string status = "Starting...";
    volatile bool lastHealthy;

    void SetStatus(string text)
    {
        status = text;
        if (text.StartsWith("Hub running")) lastHealthy = true;
        else if (text == "Hub stopped") lastHealthy = false;
        ui.Post(delegate { UpdateMenu(); }, null);
    }

    void UpdateMenu()
    {
        bool ours = hub != null && !hub.HasExited;
        bool up = ours || lastHealthy;
        if (!ours && up && !status.StartsWith("Hub running")) status = "Hub running (started elsewhere)";
        if (!up && status.StartsWith("Hub running")) status = "Hub stopped";
        statusItem.Text = status + (up && hubVersion.Length > 0 && status.StartsWith("Hub running") ? "  ·  v" + hubVersion : "");
        startItem.Enabled = !up;
        stopItem.Enabled = up;
        restartItem.Enabled = up;
        string tip = "Crosstalk - " + status;
        tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
    }

    string balloonPath;

    void Balloon(string title, string text, ToolTipIcon icon) { Balloon(title, text, icon, null); }

    void Balloon(string title, string text, ToolTipIcon icon, string clickPath)
    {
        ui.Post(delegate { if (!quitting) { balloonPath = clickPath; tray.ShowBalloonTip(5000, title, text, icon); } }, null);
    }

    void Log(string line)
    {
        lock (logLock)
        {
            try
            {
                if (log == null)
                {
                    // Keep one previous log; start fresh when it grows past 5 MB.
                    if (File.Exists(logFile) && new FileInfo(logFile).Length > 5 * 1024 * 1024)
                    {
                        string old = logFile + ".1";
                        if (File.Exists(old)) File.Delete(old);
                        File.Move(logFile, old);
                    }
                    log = new StreamWriter(new FileStream(logFile, FileMode.Append, FileAccess.Write, FileShare.ReadWrite), new UTF8Encoding(false)) { AutoFlush = true };
                }
                log.WriteLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "  " + line);
            }
            catch { }
        }
    }

    static Dictionary<string, string> ReadEnv(string file)
    {
        var d = new Dictionary<string, string>();
        if (!File.Exists(file)) return d;
        foreach (string raw in File.ReadAllLines(file))
        {
            string line = raw.Trim();
            if (line.Length == 0 || line.StartsWith("#")) continue;
            int eq = line.IndexOf('=');
            if (eq <= 0) continue;
            string v = line.Substring(eq + 1).Trim();
            if (v.Length >= 2 && (v[0] == '"' || v[0] == '\'') && v[v.Length - 1] == v[0]) v = v.Substring(1, v.Length - 2);
            d[line.Substring(0, eq).Trim()] = v;
        }
        return d;
    }

    static int ParseInt(string s, int fallback)
    {
        int n;
        return int.TryParse(s, out n) ? n : fallback;
    }
}

// Swapping the tray app after an update: Windows lets a running exe be renamed, not overwritten.
static class Updates
{
    static string Exe { get { return Application.ExecutablePath; } }

    public static bool PendingExe() { return File.Exists(Exe + ".new"); }

    public static void CleanupOld()
    {
        try { if (File.Exists(Exe + ".old")) File.Delete(Exe + ".old"); } catch { }
    }

    public static bool Swap(string args)
    {
        try
        {
            if (!PendingExe()) return false;
            string old = Exe + ".old";
            if (File.Exists(old)) File.Delete(old);
            File.Move(Exe, old);
            try { File.Move(Exe + ".new", Exe); }
            catch { File.Move(old, Exe); return false; }
            Process.Start(new ProcessStartInfo(Exe, args) { UseShellExecute = false, WorkingDirectory = Path.GetDirectoryName(Exe) });
            return true;
        }
        catch { return false; }
    }

    // At startup (e.g. an update installed while the app wasn't running the hub).
    public static bool SwapPendingExe(string extraArgs)
    {
        if (!PendingExe()) return false;
        return Swap((extraArgs + " --wait " + Process.GetCurrentProcess().Id).Trim());
    }
}

// A dark, rounded tray menu that matches the Midnight sky theme.
static class DarkMenu
{
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    public static void Apply(ContextMenuStrip menu)
    {
        menu.Renderer = new ToolStripProfessionalRenderer(new Colors()) { RoundedEdges = true };
        menu.Renderer.RenderItemText += delegate (object s, ToolStripItemTextRenderEventArgs e)
        {
            e.TextColor = !e.Item.Enabled ? Color.FromArgb(0x83, 0x91, 0xb3) : Color.FromArgb(0xe7, 0xed, 0xfb);
        };
        menu.BackColor = Color.FromArgb(0x0f, 0x19, 0x30);
        menu.ForeColor = Color.FromArgb(0xe7, 0xed, 0xfb);
        menu.ShowImageMargin = false;
        menu.ShowCheckMargin = true;
        menu.Padding = new Padding(4, 6, 4, 6);
        menu.Font = new Font("Segoe UI", 9.5f);
        foreach (ToolStripItem it in menu.Items)
        {
            it.ForeColor = Color.FromArgb(0xe7, 0xed, 0xfb);
            if (!(it is ToolStripSeparator)) it.Padding = new Padding(6, 5, 6, 5);
        }
        menu.Opened += delegate
        {
            try
            {
                int round = 2; // DWMWCP_ROUND (Windows 11)
                DwmSetWindowAttribute(menu.Handle, 33, ref round, sizeof(int));
            }
            catch { }
        };
    }

    class Colors : ProfessionalColorTable
    {
        static readonly Color Bg = Color.FromArgb(0x0f, 0x19, 0x30);
        static readonly Color Hover = Color.FromArgb(0x1f, 0x33, 0x5e);
        static readonly Color Line = Color.FromArgb(0x22, 0x33, 0x58);
        public override Color ToolStripDropDownBackground { get { return Bg; } }
        public override Color ImageMarginGradientBegin { get { return Bg; } }
        public override Color ImageMarginGradientMiddle { get { return Bg; } }
        public override Color ImageMarginGradientEnd { get { return Bg; } }
        public override Color MenuBorder { get { return Line; } }
        public override Color MenuItemBorder { get { return Hover; } }
        public override Color MenuItemSelected { get { return Hover; } }
        public override Color MenuItemSelectedGradientBegin { get { return Hover; } }
        public override Color MenuItemSelectedGradientEnd { get { return Hover; } }
        public override Color SeparatorDark { get { return Line; } }
        public override Color SeparatorLight { get { return Bg; } }
        public override Color CheckBackground { get { return Color.FromArgb(0x5b, 0x8c, 0xff); } }
        public override Color CheckSelectedBackground { get { return Color.FromArgb(0x5b, 0x8c, 0xff); } }
        public override Color CheckPressedBackground { get { return Color.FromArgb(0x5b, 0x8c, 0xff); } }
    }
}
