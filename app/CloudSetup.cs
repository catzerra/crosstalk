// CrosstalkCloudSetup.exe: installs the small Crosstalk desktop app that opens a Crosstalk server
// (crosstalk.kiet.tech) in its own window. Nothing runs on the user's PC except the tray icon, so no
// Node.js and no local hub; chats live on the server.
// Built by tools/build-cloud-setup.js (C# 5, .NET Framework csc). The app (Crosstalk.exe) rides along as
// an embedded resource; server.txt carries the server address.
//
// Silent use (for testing): CrosstalkCloudSetup.exe /S [/D=<folder>] [/noshortcuts] [/nolaunch] [/autostart]
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class CloudSetupMain
{
    [STAThread]
    static int Main(string[] args)
    {
        var o = new CloudOptions();
        foreach (string a in args)
        {
            string l = a.ToLowerInvariant();
            if (l == "/s" || l == "--silent") o.Silent = true;
            else if (l.StartsWith("/d=")) o.Dir = a.Substring(3).Trim('"');
            else if (l == "/noshortcuts") o.Shortcuts = false;
            else if (l == "/nolaunch") o.Launch = false;
            else if (l == "/autostart") o.AutoStart = true;
        }
        if (o.Silent)
        {
            try { new CloudInstaller(o, Console.WriteLine).Run(); return 0; }
            catch (Exception e) { Console.Error.WriteLine("Setup failed: " + e.Message); return 1; }
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new CloudSetupForm(o));
        return 0;
    }
}

class CloudOptions
{
    public bool Silent;
    public string Dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Crosstalk Cloud");
    public bool Shortcuts = true;
    public bool AutoStart;
    public bool Launch = true;
}

static class CloudInfo
{
    public static readonly string Server = ReadServer();
    public static string Host { get { try { return new Uri(Server).Host; } catch { return Server; } } }

    static string ReadServer()
    {
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("server.txt"))
        {
            if (s == null) return "https://crosstalk.kiet.tech";
            using (var r = new StreamReader(s)) return r.ReadToEnd().Trim().TrimEnd('/');
        }
    }
}

class CloudInstaller
{
    readonly CloudOptions o;
    readonly Action<string> say;
    public CloudInstaller(CloudOptions opt, Action<string> progress) { o = opt; say = progress; }

    string AppExe { get { return Path.Combine(o.Dir, "Crosstalk.exe"); } }

    public void Run()
    {
        string dir = Path.GetFullPath(o.Dir);
        o.Dir = dir;
        say("Closing Crosstalk if it is running...");
        foreach (Process p in Process.GetProcessesByName("Crosstalk"))
        {
            try { if (string.Equals(p.MainModule.FileName, AppExe, StringComparison.OrdinalIgnoreCase)) { p.Kill(); p.WaitForExit(5000); } } catch { }
        }
        say("Copying the app...");
        Directory.CreateDirectory(dir);
        using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Crosstalk.exe"))
        {
            if (s == null) throw new Exception("this setup file is damaged (no app inside)");
            string tmp = AppExe + ".tmp";
            using (var f = File.Create(tmp)) s.CopyTo(f);
            if (File.Exists(AppExe)) File.Delete(AppExe);
            File.Move(tmp, AppExe);
        }
        File.WriteAllText(Path.Combine(dir, "server.txt"), CloudInfo.Server + "\r\n");

        if (o.Shortcuts)
        {
            say("Adding shortcuts...");
            Shortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), ShortcutName(Environment.SpecialFolder.Programs)), dir);
            Shortcut(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), ShortcutName(Environment.SpecialFolder.DesktopDirectory)), dir);
        }
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run"))
        {
            if (o.AutoStart) k.SetValue("Crosstalk-Cloud", "\"" + AppExe + "\" --background");
            else k.DeleteValue("Crosstalk-Cloud", false);
        }
        using (RegistryKey k = Registry.CurrentUser.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\CrosstalkCloud"))
        {
            k.SetValue("DisplayName", "Crosstalk (" + CloudInfo.Host + ")");
            k.SetValue("DisplayVersion", "1.0.0");
            k.SetValue("Publisher", "Crosstalk");
            k.SetValue("InstallLocation", dir);
            k.SetValue("DisplayIcon", AppExe + ",0");
            k.SetValue("UninstallString", "\"" + AppExe + "\" --uninstall");
            k.SetValue("QuietUninstallString", "\"" + AppExe + "\" --uninstall /S");
            k.SetValue("EstimatedSize", 120, RegistryValueKind.DWord);
            k.SetValue("NoModify", 1, RegistryValueKind.DWord);
            k.SetValue("NoRepair", 1, RegistryValueKind.DWord);
        }
        if (o.Launch)
        {
            say("Opening Crosstalk...");
            Process.Start(new ProcessStartInfo(AppExe) { UseShellExecute = false, WorkingDirectory = dir });
        }
        say("Done.");
    }

    // "Crosstalk", unless a full Crosstalk install (a local hub) already owns that shortcut.
    string ShortcutName(Environment.SpecialFolder where)
    {
        string lnk = Path.Combine(Environment.GetFolderPath(where), "Crosstalk.lnk");
        if (!File.Exists(lnk)) return "Crosstalk.lnk";
        try { if (Target(lnk).StartsWith(o.Dir, StringComparison.OrdinalIgnoreCase)) return "Crosstalk.lnk"; } catch { }
        return "Crosstalk (cloud).lnk";
    }

    static string Target(string lnk)
    {
        Type t = Type.GetTypeFromProgID("WScript.Shell");
        object shell = Activator.CreateInstance(t);
        object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, shell, new object[] { lnk });
        return (string)sc.GetType().InvokeMember("TargetPath", BindingFlags.GetProperty, null, sc, null) ?? "";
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
        st.InvokeMember("Description", BindingFlags.SetProperty, null, sc, new object[] { "Crosstalk on " + CloudInfo.Host });
        st.InvokeMember("Save", BindingFlags.InvokeMethod, null, sc, null);
    }
}

class CloudSetupForm : Form
{
    static readonly Color Bg = Color.FromArgb(11, 13, 42), Panel2 = Color.FromArgb(21, 26, 72), Line = Color.FromArgb(43, 48, 112),
        Text1 = Color.FromArgb(241, 237, 249), Dim = Color.FromArgb(166, 162, 204), Accent = Color.FromArgb(244, 163, 196), Ok = Color.FromArgb(126, 224, 168), Bad = Color.FromArgb(255, 111, 134);
    readonly CloudOptions o;
    readonly CheckBox desktopBox, autoBox, launchBox;
    readonly Label statusLabel;
    readonly Button installBtn, cancelBtn;
    readonly ProgressBar bar;

    public CloudSetupForm(CloudOptions opt)
    {
        o = opt;
        Text = "Install Crosstalk";
        BackColor = Bg; ForeColor = Text1;
        Font = new Font("Segoe UI", 9.5f);
        FormBorderStyle = FormBorderStyle.FixedDialog; MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        ClientSize = new Size(560, 360);
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        int y = 22;
        Add(new Label { Text = "Crosstalk", Font = new Font("Segoe UI Semibold", 20f), AutoSize = true, Location = new Point(24, y) });
        Add(new Label { Text = CloudInfo.Host, ForeColor = Dim, AutoSize = true, Location = new Point(170, y + 14) });
        y += 52;
        Add(new Label
        {
            Text = "The Crosstalk app for this PC. It opens Crosstalk on " + CloudInfo.Host + " in its own window and sits in the tray. " +
                   "Your chats live on the server, so you can use it any time. Log in with your Crosstalk account, or use the invite link you were sent to make one.",
            ForeColor = Dim, Location = new Point(24, y), Size = new Size(512, 62)
        });
        y += 76;
        desktopBox = Check("Desktop and Start menu shortcuts", y, true); y += 28;
        autoBox = Check("Start Crosstalk with Windows (quietly, in the tray)", y, false); y += 28;
        launchBox = Check("Open Crosstalk when setup is done", y, true); y += 40;

        bar = new ProgressBar { Location = new Point(24, y), Size = new Size(512, 8), Style = ProgressBarStyle.Marquee, Visible = false };
        Add(bar); y += 14;
        statusLabel = new Label { ForeColor = Dim, Location = new Point(24, y), Size = new Size(512, 40) };
        Add(statusLabel);

        cancelBtn = Btn("Cancel", new Point(330, 310), 96);
        cancelBtn.Click += delegate { Close(); };
        installBtn = Btn("Install", new Point(436, 310), 100);
        installBtn.BackColor = Accent; installBtn.ForeColor = Color.FromArgb(30, 16, 40);
        installBtn.Font = new Font("Segoe UI Semibold", 10f);
        installBtn.Click += delegate { Install(); };
        AcceptButton = installBtn;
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

    void Install()
    {
        o.Shortcuts = desktopBox.Checked; o.AutoStart = autoBox.Checked; o.Launch = launchBox.Checked;
        foreach (Control c in Controls) if (c != statusLabel && c != bar) c.Enabled = false;
        bar.Visible = true;
        var ui = SynchronizationContext.Current;
        new Thread(delegate ()
        {
            string error = null;
            try { new CloudInstaller(o, delegate (string s) { ui.Post(delegate { statusLabel.Text = s; }, null); }).Run(); }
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
                statusLabel.Text = "Crosstalk is installed." + (o.Launch ? " It is opening now." : " Open it from the Start menu.");
                cancelBtn.Enabled = true; cancelBtn.Text = "Close"; cancelBtn.BackColor = Accent; cancelBtn.ForeColor = Color.FromArgb(30, 16, 40);
                AcceptButton = cancelBtn;
            }, null);
        }) { IsBackground = true }.Start();
    }
}
