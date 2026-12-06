// CrosstalkSetup.exe: a one-file installer you can send to other people.
// Built by tools/build-setup.js (C# 5, .NET Framework csc). The app files ride along as an embedded
// payload.tar.gz; setup.txt carries the version and the update feed.
//
// Each install is independent: it lives in its own folder (default %LOCALAPPDATA%\Programs\Crosstalk),
// keeps its own chats, rooms, Playbook, tasks and accounts in <folder>\data, and its bots use the
// sign-ins of whoever runs it. Nothing from the publisher's PC is included.
//
// Silent use (for testing): CrosstalkSetup.exe /S [/D=<folder>] [/noshortcuts] [/nolaunch] [/token=<t>]
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class SetupMain
{
    [STAThread]
    static int Main(string[] args)
    {
        var opt = new Options();
        foreach (string a in args)
        {
            string l = a.ToLowerInvariant();
            if (l == "/s" || l == "--silent") opt.Silent = true;
            else if (l.StartsWith("/d=")) opt.Dir = a.Substring(3).Trim('"');
            else if (l == "/noshortcuts") opt.Shortcuts = false;
            else if (l == "/nolaunch") opt.Launch = false;
            else if (l.StartsWith("/token=")) opt.Token = a.Substring(7);
        }
        if (opt.Silent)
        {
            try { new Installer(opt, Console.WriteLine).Run(); return 0; }
            catch (Exception e) { Console.Error.WriteLine("Setup failed: " + e.Message); return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new SetupForm(opt));
        return 0;
    }
}

class Options
{
    public bool Silent;
    public string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Crosstalk");
    public bool Shortcuts = true;
    public bool AutoStart;
    public bool Launch = true;
    public bool Updates = true;
    public string Token = "";
}

static class Info
{
    public static string Version = "";
    public static string Feed = "";
    static Info()
    {
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("setup.txt"))
        using (var r = new StreamReader(s))
        {
            string line;
            while ((line = r.ReadLine()) != null)
            {
                int i = line.IndexOf('=');
                if (i < 0) continue;
                string k = line.Substring(0, i).Trim(), v = line.Substring(i + 1).Trim();
                if (k == "version") Version = v;
                else if (k == "feed") Feed = v;
            }
        }
    }
}

class Installer
{
    readonly Options o;
    readonly Action<string> log;
    public Installer(Options opt, Action<string> log) { o = opt; this.log = log; }

    public string AppExe { get { return Path.Combine(o.Dir, "app", "Crosstalk.exe"); } }

    public void Run()
    {
        string dir = Path.GetFullPath(o.Dir);
        o.Dir = dir;
        Directory.CreateDirectory(dir);
        int port = ReadPort(dir);

        log("Closing Crosstalk if it is running from this folder...");
        StopRunning(dir, port);

        log("Unpacking files...");
        string tmp = Path.Combine(Path.GetTempPath(), "crosstalk-setup-" + Guid.NewGuid().ToString("N") + ".tar.gz");
        try
        {
            using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("payload.tar.gz"))
            using (FileStream f = File.Create(tmp)) s.CopyTo(f);
            // The payload never contains data\, .env or agents.json, so an update-in-place keeps them.
            string tar = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "tar.exe");
            if (!File.Exists(tar)) throw new Exception("Windows tar.exe not found (needs Windows 10 1803 or newer).");
            Run(tar, "-xzf \"" + tmp + "\" -C \"" + dir + "\"", 600000);
        }
        finally { try { File.Delete(tmp); } catch { } }
        string swapped = Path.Combine(dir, "app", "Crosstalk.exe.new");
        if (File.Exists(swapped)) { try { File.Delete(swapped); } catch { } }

        log("Writing settings...");
        Directory.CreateDirectory(Path.Combine(dir, "data"));
        WriteEnv(dir);

        if (o.Shortcuts)
        {
            log("Adding shortcuts...");
            Shortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Crosstalk.lnk"), dir);
            Shortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Crosstalk.lnk"), dir);
        }
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
        {
            // Same per-install value name as the tray app's "Start with Windows".
            string name = "Crosstalk-" + InstallId(dir);
            if (o.AutoStart) k.SetValue(name, "\"" + AppExe + "\" --background");
            else k.DeleteValue(name, false);
        }
        RegisterUninstall(dir);
        log("Installed Crosstalk " + Info.Version + " in " + dir);
        if (o.Launch) Process.Start(new ProcessStartInfo(AppExe) { WorkingDirectory = dir, UseShellExecute = true });
    }

    public static string InstallId(string dir)
    {
        using (var sha = System.Security.Cryptography.SHA1.Create())
        {
            byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(dir.TrimEnd('\\').ToLowerInvariant()));
            return BitConverter.ToString(h, 0, 4).Replace("-", "").ToLowerInvariant();
        }
    }

    static bool PortFree(int port)
    {
        try
        {
            var l = new System.Net.Sockets.TcpListener(IPAddress.Loopback, port);
            l.Start(); l.Stop();
            return true;
        }
        catch { return false; }
    }

    static int ReadPort(string dir)
    {
        try
        {
            foreach (string line in File.ReadAllLines(Path.Combine(dir, ".env")))
            {
                string t = line.Trim();
                if (t.StartsWith("CROSSTALK_PORT=")) { int p; if (int.TryParse(t.Substring(15).Trim(), out p)) return p; }
            }
        }
        catch { }
        return 7777;
    }

    // Stops only a Crosstalk that runs from this folder (an earlier version being updated).
    static void StopRunning(string dir, int port)
    {
        string exe = Path.Combine(dir, "app", "Crosstalk.exe");
        bool ours = false;
        foreach (Process p in Process.GetProcessesByName("Crosstalk"))
        {
            try { if (string.Equals(p.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase)) ours = true; } catch { }
        }
        if (!ours) return;
        try
        {
            var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/admin/shutdown");
            req.Method = "POST"; req.ContentType = "application/json"; req.Timeout = 4000;
            byte[] body = Encoding.UTF8.GetBytes("{}");
            using (Stream s = req.GetRequestStream()) s.Write(body, 0, body.Length);
            req.GetResponse().Close();
        }
        catch { }
        foreach (Process p in Process.GetProcessesByName("Crosstalk"))
        {
            try { if (string.Equals(p.MainModule.FileName, exe, StringComparison.OrdinalIgnoreCase)) { p.Kill(); p.WaitForExit(5000); } } catch { }
        }
        Thread.Sleep(800);
    }

    void WriteEnv(string dir)
    {
        string env = Path.Combine(dir, ".env");
        var lines = new List<string>();
        if (File.Exists(env)) lines.AddRange(File.ReadAllLines(env));
        else
        {
            lines.Add("# Settings for this Crosstalk install. Your chats, rooms and Playbook are in the data folder next to this file.");
            lines.Add("# See .env.example for everything you can set (API keys for extra bots, port, ...).");
        }
        // Another Crosstalk (someone else's install on this PC) already uses 7777: give this one its own port.
        bool hasPort = false;
        foreach (string l in lines) if (l.TrimStart().StartsWith("CROSSTALK_PORT=")) hasPort = true;
        if (!hasPort && !PortFree(7777))
        {
            for (int p = 7778; p < 7800; p++)
                if (PortFree(p)) { Set(lines, "CROSSTALK_PORT", p.ToString()); log("Port 7777 is in use here, so this install uses " + p + "."); break; }
        }
        if (o.Updates && Info.Feed.Length > 0)
        {
            Set(lines, "CROSSTALK_UPDATE_URL", Info.Feed);
            if (o.Token.Trim().Length > 0) Set(lines, "CROSSTALK_UPDATE_TOKEN", o.Token.Trim());
        }
        File.WriteAllLines(env, lines.ToArray());
    }

    static void Set(List<string> lines, string key, string value)
    {
        for (int i = 0; i < lines.Count; i++)
            if (lines[i].TrimStart().StartsWith(key + "=")) { lines[i] = key + "=" + value; return; }
        lines.Add(key + "=" + value);
    }

    void Shortcut(string lnk, string dir)
    {
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(t);
        object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
        Type st = sc.GetType();
        st.InvokeMember("TargetPath", BindingFlags.SetProperty, null, sc, new object[] { AppExe });
        st.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, sc, new object[] { dir });
        st.InvokeMember("IconLocation", BindingFlags.SetProperty, null, sc, new object[] { AppExe + ",0" });
        st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "Crosstalk: shared chat hub for your AI agents" });
        st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
    }

    void RegisterUninstall(string dir)
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\Crosstalk"))
        {
            string ps = Path.Combine(dir, "app", "uninstall.ps1");
            k.SetValue("DisplayName", "Crosstalk");
            k.SetValue("DisplayVersion", Info.Version);
            k.SetValue("Publisher", "Crosstalk");
            k.SetValue("InstallLocation", dir);
            k.SetValue("DisplayIcon", AppExe + ",0");
            k.SetValue("UninstallString", "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \"" + ps + "\"");
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
    }

    static string Run(string file, string args, int timeoutMs)
    {
        var psi = new ProcessStartInfo(file, args) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true, RedirectStandardOutput = true };
        using (Process p = Process.Start(psi))
        {
            string err = p.StandardError.ReadToEnd();
            p.StandardOutput.ReadToEnd();
            if (!p.WaitForExit(timeoutMs)) { try { p.Kill(); } catch { } throw new Exception(Path.GetFileName(file) + " took too long"); }
            if (p.ExitCode != 0) throw new Exception(Path.GetFileName(file) + " failed: " + err.Trim());
            return err;
        }
    }

    // Node.js 20+ on PATH or in the usual places; null if missing.
    public static string NodeVersion()
    {
        var places = new List<string>();
        foreach (string d in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';'))
            if (d.Trim().Length > 0) places.Add(Path.Combine(d.Trim().Trim('"'), "node.exe"));
        places.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"nodejs\node.exe"));
        places.Add(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"));
        foreach (string f in places)
        {
            try
            {
                if (!File.Exists(f)) continue;
                var psi = new ProcessStartInfo(f, "--version") { UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true };
                using (Process p = Process.Start(psi))
                {
                    string v = p.StandardOutput.ReadToEnd().Trim();
                    p.WaitForExit(5000);
                    if (v.Length > 0) return v;
                }
            }
            catch { }
        }
        return null;
    }

    public static bool NodeOk(string v)
    {
        if (v == null) return false;
        int major;
        string s = v.TrimStart('v');
        int dot = s.IndexOf('.');
        return int.TryParse(dot > 0 ? s.Substring(0, dot) : s, out major) && major >= 20;
    }
}

class SetupForm : Form
{
    static readonly Color Bg = Color.FromArgb(11, 13, 42), Panel2 = Color.FromArgb(21, 26, 72), Line = Color.FromArgb(43, 48, 112),
        Text1 = Color.FromArgb(241, 237, 249), Dim = Color.FromArgb(166, 162, 204), Accent = Color.FromArgb(244, 163, 196), Ok = Color.FromArgb(126, 224, 168), Bad = Color.FromArgb(255, 111, 134);
    readonly Options o;
    readonly TextBox dirBox, tokenBox;
    readonly CheckBox desktopBox, autoBox, updatesBox, launchBox;
    readonly Label nodeLabel, statusLabel;
    readonly Button nodeBtn, installBtn, cancelBtn;
    readonly ProgressBar bar;

    public SetupForm(Options opt)
    {
        o = opt;
        Text = "Install Crosstalk " + Info.Version;
        BackColor = Bg; ForeColor = Text1;
        Font = new Font("Segoe UI", 9.5f);
        FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(600, 520);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        int y = 22;
        Add(new Label { Text = "Crosstalk", Font = new Font("Segoe UI Semibold", 20f), AutoSize = true, Location = new Point(24, y) });
        Add(new Label { Text = "version " + Info.Version, ForeColor = Dim, AutoSize = true, Location = new Point(170, y + 14) });
        y += 50;
        Add(new Label
        {
            Text = "One shared chat for your AI agents. This installs Crosstalk for you on this PC. Your chats, rooms, Playbook and settings are yours: they stay in the install folder on this PC and are never shared with whoever sent you this. The bots use your own Claude Code / Codex sign-ins or API keys.",
            ForeColor = Dim, Location = new Point(24, y), Size = new Size(552, 58)
        });
        y += 70;

        Add(new Label { Text = "Install folder", AutoSize = true, Location = new Point(24, y) }); y += 22;
        dirBox = new TextBox { Text = o.Dir, Location = new Point(24, y), Size = new Size(462, 26), BackColor = Panel2, ForeColor = Text1, BorderStyle = BorderStyle.FixedSingle };
        Add(dirBox);
        var browse = Btn("Browse...", new Point(494, y - 2), 82);
        browse.Click += delegate
        {
            using (var d = new FolderBrowserDialog { SelectedPath = Directory.Exists(dirBox.Text) ? dirBox.Text : "" })
                if (d.ShowDialog(this) == DialogResult.OK) dirBox.Text = Path.Combine(d.SelectedPath, d.SelectedPath.EndsWith("Crosstalk", StringComparison.OrdinalIgnoreCase) ? "" : "Crosstalk");
        };
        y += 42;

        nodeLabel = new Label { AutoSize = false, Location = new Point(24, y + 4), Size = new Size(400, 22) };
        Add(nodeLabel);
        nodeBtn = Btn("Install Node.js", new Point(430, y), 146);
        nodeBtn.Click += delegate { InstallNode(); };
        y += 40;

        desktopBox = Check("Desktop and Start menu shortcuts", y, true); y += 28;
        autoBox = Check("Start Crosstalk with Windows (runs quietly in the tray)", y, false); y += 28;
        launchBox = Check("Open Crosstalk when setup is done", y, true); y += 28;
        updatesBox = Check(Info.Feed.Length > 0 ? "Get updates from the publisher" : "Updates (no feed in this installer)", y, Info.Feed.Length > 0);
        updatesBox.Enabled = Info.Feed.Length > 0;
        y += 28;
        Add(new Label { Text = "Update key (optional: only if the publisher gave you one)", ForeColor = Dim, AutoSize = true, Location = new Point(44, y) }); y += 22;
        tokenBox = new TextBox { Location = new Point(44, y), Size = new Size(532, 26), UseSystemPasswordChar = true, BackColor = Panel2, ForeColor = Text1, BorderStyle = BorderStyle.FixedSingle, Text = o.Token };
        Add(tokenBox);
        updatesBox.CheckedChanged += delegate { tokenBox.Enabled = updatesBox.Checked; };
        tokenBox.Enabled = updatesBox.Checked;
        y += 40;

        bar = new ProgressBar { Location = new Point(24, y), Size = new Size(552, 8), Style = ProgressBarStyle.Marquee, Visible = false };
        Add(bar); y += 14;
        statusLabel = new Label { ForeColor = Dim, Location = new Point(24, y), Size = new Size(552, 40) };
        Add(statusLabel);

        cancelBtn = Btn("Cancel", new Point(370, 470), 96);
        cancelBtn.Click += delegate { Close(); };
        installBtn = Btn("Install", new Point(476, 470), 100);
        installBtn.BackColor = Accent; installBtn.ForeColor = Color.FromArgb(30, 16, 40);
        installBtn.Font = new Font("Segoe UI Semibold", 10f);
        installBtn.Click += delegate { Install(); };
        AcceptButton = installBtn;
        Shown += delegate { CheckNode(); };
    }

    void Add(Control c) { Controls.Add(c); }

    Button Btn(string text, Point at, int w)
    {
        var b = new Button { Text = text, Location = at, Size = new Size(w, 32), FlatStyle = FlatStyle.Flat, BackColor = Panel2, ForeColor = Text1, Cursor = Cursors.Hand };
        b.FlatAppearance.BorderColor = Line;
        Add(b);
        return b;
    }

    CheckBox Check(string text, int y, bool on)
    {
        var c = new CheckBox { Text = text, Checked = on, AutoSize = true, Location = new Point(24, y), ForeColor = Text1, Cursor = Cursors.Hand };
        Add(c);
        return c;
    }

    bool nodeOk;
    void CheckNode()
    {
        string v = Installer.NodeVersion();
        nodeOk = Installer.NodeOk(v);
        if (nodeOk) { nodeLabel.Text = "Node.js " + v + " found"; nodeLabel.ForeColor = Ok; nodeBtn.Visible = false; }
        else
        {
            nodeLabel.Text = v == null ? "Node.js is needed (version 20 or newer) and was not found." : "Node.js " + v + " is too old: version 20 or newer is needed.";
            nodeLabel.ForeColor = Bad; nodeBtn.Visible = true;
        }
    }

    void InstallNode()
    {
        try
        {
            // winget asks you to accept its terms in the window that opens.
            var p = Process.Start(new ProcessStartInfo("cmd.exe", "/c winget install -e --id OpenJS.NodeJS.LTS & echo. & echo Done. You can close this window. & pause") { UseShellExecute = true });
            nodeBtn.Enabled = false; nodeLabel.Text = "Installing Node.js in the other window..."; nodeLabel.ForeColor = Dim;
            var t = new System.Windows.Forms.Timer { Interval = 2000 };
            t.Tick += delegate { if (p.HasExited) { t.Stop(); nodeBtn.Enabled = true; CheckNode(); } };
            t.Start();
        }
        catch
        {
            Process.Start(new ProcessStartInfo("https://nodejs.org/en/download") { UseShellExecute = true });
            nodeLabel.Text = "Install the LTS version from nodejs.org, then come back here.";
        }
    }

    void Install()
    {
        if (!nodeOk && MessageBox.Show(this, "Node.js 20 or newer was not found. Crosstalk will not start until it is installed.\n\nInstall Crosstalk anyway?", "Crosstalk", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes) return;
        o.Dir = dirBox.Text.Trim();
        o.Shortcuts = desktopBox.Checked; o.AutoStart = autoBox.Checked; o.Launch = launchBox.Checked && nodeOk;
        o.Updates = updatesBox.Checked; o.Token = tokenBox.Text;
        foreach (Control c in Controls) if (c != statusLabel && c != bar) c.Enabled = false;
        bar.Visible = true;
        var ui = SynchronizationContext.Current;
        new Thread(delegate ()
        {
            string error = null;
            try { new Installer(o, delegate (string s) { ui.Post(delegate { statusLabel.Text = s; }, null); }).Run(); }
            catch (Exception e) { error = e.Message; }
            ui.Post(delegate
            {
                bar.Visible = false;
                if (error != null)
                {
                    statusLabel.ForeColor = Bad; statusLabel.Text = "Setup failed: " + error;
                    foreach (Control c in Controls) c.Enabled = true;
                    return;
                }
                statusLabel.ForeColor = Ok;
                statusLabel.Text = "Crosstalk " + Info.Version + " is installed." + (o.Launch ? " It is starting in the tray." : " Open it from the Start menu.");
                cancelBtn.Enabled = true; cancelBtn.Text = "Close"; cancelBtn.BackColor = Accent; cancelBtn.ForeColor = Color.FromArgb(30, 16, 40);
                AcceptButton = cancelBtn;
            }, null);
        }) { IsBackground = true }.Start();
    }
}
