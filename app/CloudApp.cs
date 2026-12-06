// Crosstalk (cloud): the small desktop app for people who use a Crosstalk server (crosstalk.kiet.tech).
// No hub runs on this PC: a tray icon opens the server's chat in its own app window (Edge or Chrome in
// --app mode, with its own profile so the login is remembered). Chats live on the server, so it works
// whenever the server is up, whatever other PCs are doing.
//
// The server address is in server.txt next to this exe (written by CloudSetup.exe).
// Built by tools/build-cloud-setup.js with the .NET Framework C# compiler (C# 5 only).
//
//   Crosstalk.exe               open the window (or, if already running, ask that copy to open it)
//   Crosstalk.exe --background  tray only (Start with Windows uses this)
//   Crosstalk.exe --uninstall   remove this install (Settings > Apps > Crosstalk)
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: System.Reflection.AssemblyTitle("Crosstalk")]
[assembly: System.Reflection.AssemblyProduct("Crosstalk")]
[assembly: System.Reflection.AssemblyVersion("1.0.0.0")]

static class CloudProgram
{
    public const string MutexName = "Local\\Crosstalk.Cloud.Tray";
    public const string ShowEventName = "Local\\Crosstalk.Cloud.Tray.Show";
    public const string RunValue = "Crosstalk-Cloud";
    public const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\CrosstalkCloud";
    public const string DefaultServer = "https://crosstalk.kiet.tech";

    public static string Dir { get { return Path.GetDirectoryName(Application.ExecutablePath); } }

    public static string Server()
    {
        try
        {
            string f = Path.Combine(Dir, "server.txt");
            if (File.Exists(f))
            {
                string s = File.ReadAllText(f).Trim().TrimEnd('/');
                if (Regex.IsMatch(s, "^https?://[^\\s/]+(:\\d+)?$")) return s;
            }
        }
        catch { }
        return DefaultServer;
    }

    [STAThread]
    static void Main(string[] args)
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        if (Array.IndexOf(args, "--uninstall") >= 0) { Uninstaller.Run(Array.IndexOf(args, "/S") >= 0); return; }
        bool background = Array.IndexOf(args, "--background") >= 0;
        bool created;
        using (var mutex = new Mutex(true, MutexName, out created))
        {
            if (!created)
            {
                try { EventWaitHandle.OpenExisting(ShowEventName).Set(); } catch { }
                return;
            }
            Application.Run(new CloudTray(background));
            GC.KeepAlive(mutex);
        }
    }
}

class CloudTray : ApplicationContext
{
    readonly string server = CloudProgram.Server();
    readonly NotifyIcon tray;
    readonly SynchronizationContext ui;
    readonly ToolStripMenuItem statusItem, autoStartItem;
    volatile int state; // 0 checking, 1 online, 2 unreachable
    string version = "";
    bool wasDown;

    public CloudTray(bool background)
    {
        ui = new WindowsFormsSynchronizationContext();
        SynchronizationContext.SetSynchronizationContext(ui);
        string host = new Uri(server).Host;

        var menu = new ContextMenuStrip();
        statusItem = new ToolStripMenuItem("Connecting to " + host + "...") { Enabled = false };
        menu.Items.Add(statusItem);
        menu.Items.Add(new ToolStripSeparator());
        var openItem = new ToolStripMenuItem("Open Crosstalk", null, delegate { OpenWindow("/"); });
        openItem.Font = new Font(openItem.Font, FontStyle.Bold);
        menu.Items.Add(openItem);
        menu.Items.Add(new ToolStripMenuItem("Open in my browser", null, delegate { ShellOpen(server + "/"); }));
        menu.Items.Add(new ToolStripSeparator());
        autoStartItem = new ToolStripMenuItem("Start with Windows", null, delegate { ToggleAutoStart(); });
        autoStartItem.Checked = AutoStartEnabled();
        menu.Items.Add(autoStartItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(new ToolStripMenuItem("Quit", null, delegate { Quit(); }));
        CloudDarkMenu.Apply(menu);

        Icon icon;
        try { icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); }
        catch { icon = SystemIcons.Application; }
        tray = new NotifyIcon { Icon = icon, Text = "Crosstalk - " + host, ContextMenuStrip = menu, Visible = true };
        tray.MouseClick += delegate (object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) OpenWindow("/"); };
        tray.BalloonTipClicked += delegate { OpenWindow("/"); };

        var ev = new EventWaitHandle(false, EventResetMode.AutoReset, CloudProgram.ShowEventName);
        new Thread(delegate ()
        {
            while (true) { ev.WaitOne(); ui.Post(delegate { OpenWindow("/"); }, null); }
        }) { IsBackground = true }.Start();

        if (!background) OpenWindow("/");

        var timer = new System.Windows.Forms.Timer { Interval = 30000 };
        timer.Tick += delegate { ThreadPool.QueueUserWorkItem(delegate { Check(); }); };
        timer.Start();
        ThreadPool.QueueUserWorkItem(delegate { Check(); });
    }

    void Check()
    {
        bool up = false;
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(server + "/health");
            req.Timeout = 8000;
            req.UserAgent = "Crosstalk-Cloud-App";
            using (var res = (HttpWebResponse)req.GetResponse())
            using (var r = new StreamReader(res.GetResponseStream()))
            {
                string body = r.ReadToEnd();
                Match m = Regex.Match(body, "\"version\"\\s*:\\s*\"([^\"]*)\"");
                if (m.Success) version = m.Groups[1].Value;
                up = res.StatusCode == HttpStatusCode.OK && body.Contains("\"crosstalk\"");
            }
        }
        catch { }
        state = up ? 1 : 2;
        ui.Post(delegate { UpdateStatus(); }, null);
    }

    void UpdateStatus()
    {
        string host = new Uri(server).Host;
        string text = state == 1 ? "Online · " + host + (version.Length > 0 ? " · v" + version : "")
                    : state == 2 ? "Can't reach " + host : "Connecting to " + host + "...";
        statusItem.Text = text;
        string tip = "Crosstalk - " + text;
        tray.Text = tip.Length > 63 ? tip.Substring(0, 63) : tip;
        if (state == 2 && !wasDown) { wasDown = true; }
        else if (state == 1 && wasDown)
        {
            wasDown = false;
            tray.ShowBalloonTip(4000, "Crosstalk is back online", host + " is reachable again.", ToolTipIcon.Info);
        }
    }

    void OpenWindow(string path)
    {
        string url = server + path;
        string browser = FindAppBrowser();
        if (browser == null) { ShellOpen(url); return; }
        string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Crosstalk", "CloudProfile");
        Directory.CreateDirectory(profile);
        string args = "--app=\"" + url + "\" --user-data-dir=\"" + profile + "\" --window-size=1440,900 --no-first-run --no-default-browser-check --force-dark-mode";
        try { Process.Start(new ProcessStartInfo(browser, args) { UseShellExecute = false }); }
        catch { ShellOpen(url); }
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

    static void ShellOpen(string target)
    {
        try { Process.Start(new ProcessStartInfo(target) { UseShellExecute = true }); } catch { }
    }

    const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";

    public static bool AutoStartEnabled()
    {
        using (RegistryKey k = Registry.CurrentUser.OpenSubKey(RunKey))
            return k != null && k.GetValue(CloudProgram.RunValue) != null;
    }

    public static void SetAutoStart(bool on)
    {
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(RunKey))
        {
            if (on) k.SetValue(CloudProgram.RunValue, "\"" + Application.ExecutablePath + "\" --background");
            else k.DeleteValue(CloudProgram.RunValue, false);
        }
    }

    void ToggleAutoStart()
    {
        SetAutoStart(!AutoStartEnabled());
        autoStartItem.Checked = AutoStartEnabled();
    }

    void Quit()
    {
        tray.Visible = false;
        tray.Dispose();
        ExitThread();
    }
}

// Settings > Apps > Crosstalk > Uninstall runs "Crosstalk.exe --uninstall".
static class Uninstaller
{
    public static void Run(bool silent)
    {
        string dir = CloudProgram.Dir;
        bool wipeLogin = false;
        if (!silent)
        {
            DialogResult ok = MessageBox.Show("Remove Crosstalk from this PC?\n\nYour chats stay on the server; you can install the app again any time.",
                "Uninstall Crosstalk", MessageBoxButtons.OKCancel, MessageBoxIcon.Question);
            if (ok != DialogResult.OK) return;
            wipeLogin = MessageBox.Show("Also sign out and forget the saved login on this PC?", "Uninstall Crosstalk",
                MessageBoxButtons.YesNo, MessageBoxIcon.Question) == DialogResult.Yes;
        }
        // Close a running tray copy (its window profile stays unless asked).
        foreach (Process p in Process.GetProcessesByName(Path.GetFileNameWithoutExtension(Application.ExecutablePath)))
        {
            try { if (p.Id != Process.GetCurrentProcess().Id && string.Equals(p.MainModule.FileName, Application.ExecutablePath, StringComparison.OrdinalIgnoreCase)) { p.Kill(); p.WaitForExit(3000); } } catch { }
        }
        try { CloudTray.SetAutoStart(false); } catch { }
        foreach (string lnk in new[] {
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Crosstalk.lnk"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Crosstalk.lnk"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Crosstalk (cloud).lnk"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Crosstalk (cloud).lnk") })
        {
            // Only our own shortcuts: a full Crosstalk install may own Crosstalk.lnk.
            try { if (File.Exists(lnk) && ShortcutTarget(lnk).StartsWith(dir, StringComparison.OrdinalIgnoreCase)) File.Delete(lnk); } catch { }
        }
        try { Registry.CurrentUser.DeleteSubKeyTree(CloudProgram.UninstallKey, false); } catch { }
        if (wipeLogin)
        {
            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Crosstalk", "CloudProfile");
            try { Directory.Delete(profile, true); } catch { }
        }
        // The running exe can't delete its own folder: a short-lived cmd does it after we exit.
        try
        {
            Process.Start(new ProcessStartInfo("cmd.exe", "/c ping -n 3 127.0.0.1 >nul & rmdir /s /q \"" + dir + "\"")
            { CreateNoWindow = true, UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden });
        }
        catch { }
        if (!silent) MessageBox.Show("Crosstalk was removed.", "Uninstall Crosstalk", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    static string ShortcutTarget(string lnk)
    {
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(t);
        object sc = t.InvokeMember("CreateShortcut", System.Reflection.BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
        return (string)sc.GetType().InvokeMember("TargetPath", System.Reflection.BindingFlags.GetProperty, null, sc, null) ?? "";
    }
}

// The same dark, rounded tray menu as the full app.
static class CloudDarkMenu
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
            try { int round = 2; DwmSetWindowAttribute(menu.Handle, 33, ref round, sizeof(int)); } catch { }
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
