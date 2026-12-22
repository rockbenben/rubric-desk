using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;

sealed class SelectionOverlay : Form
{
    Point? start;
    public Rectangle Selection { get; private set; }

    public SelectionOverlay()
    {
        Text = "DecisionDesk - Select region";
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Bounds = SystemInformation.VirtualScreen;
        TopMost = true;
        ShowInTaskbar = false;
        Cursor = Cursors.Cross;
        BackColor = Color.Black;
        Opacity = 0.32;
        DoubleBuffered = true;
        KeyDown += (s, e) => { if (e.KeyCode == Keys.Escape) Close(); };
        MouseDown += (s, e) => {
            if (e.Button != MouseButtons.Left) { Close(); return; }
            start = e.Location;
            Capture = true;
        };
        MouseMove += (s, e) => { if (start.HasValue) UpdateSelection(e.Location); };
        MouseUp += (s, e) => {
            if (!start.HasValue) return;
            UpdateSelection(e.Location);
            if (Selection.Width > 1 && Selection.Height > 1) DialogResult = DialogResult.OK;
            Close();
        };
        Shown += (s, e) => Activate();
        Deactivate += (s, e) => Close();
    }

    void UpdateSelection(Point end)
    {
        Point p = start.Value;
        Selection = Rectangle.Intersect(ClientRectangle, new Rectangle(
            Math.Min(p.X, end.X), Math.Min(p.Y, end.Y), Math.Abs(p.X-end.X), Math.Abs(p.Y-end.Y)));
        Invalidate();
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        if (!Selection.IsEmpty) e.Graphics.FillRectangle(Brushes.White, Selection);
    }
}

sealed class DesktopCapture : NativeWindow
{
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool RegisterHotKey(IntPtr window, int id, uint modifiers, uint key);
    [DllImport("user32.dll")]
    static extern bool UnregisterHotKey(IntPtr window, int id);
    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr window, StringBuilder title, int size);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr window, int command);
    [DllImport("dwmapi.dll")]
    static extern int DwmFlush();

    bool busy;
    IntPtr desk;

    [STAThread]
    static void Main()
    {
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        var app = new DesktopCapture();
        app.CreateHandle(new CreateParams());
        var window = GetForegroundWindow();
        var title = new StringBuilder(256);
        GetWindowText(window, title, title.Capacity);
        if (title.ToString().Contains("DecisionDesk")) app.desk = window;
        // Stop on a broken parent pipe, even if the server exited unexpectedly.
        var lifetime = new Thread(() => { Console.ReadLine(); Environment.Exit(0); });
        lifetime.IsBackground = true;
        lifetime.Start();
        try {
            const uint keys = 0x4003; // MOD_NOREPEAT | MOD_CONTROL | MOD_ALT
            if (!RegisterHotKey(app.Handle, 1, keys, 'J')) { Console.WriteLine("failed:J"); return; }
            if (!RegisterHotKey(app.Handle, 2, keys, 'K')) { Console.WriteLine("failed:K"); return; }
            Console.WriteLine("ready");
            Application.Run();
        } finally {
            UnregisterHotKey(app.Handle, 1);
            UnregisterHotKey(app.Handle, 2);
            app.DestroyHandle();
        }
    }

    static string ReadSelection()
    {
        var foreground = GetForegroundWindow();
        var element = AutomationElement.FocusedElement;
        object pattern;
        if (element == null || element.Current.IsPassword ||
            !element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) return "empty";
        var ranges = ((TextPattern)pattern).GetSelection();
        if (ranges.Length != 1) return "empty";
        string text = ranges[0].GetText(100001);
        if (GetForegroundWindow() != foreground || String.IsNullOrWhiteSpace(text)) return "empty";
        if (text.Length > 100000) return "large";
        return "text:" + Convert.ToBase64String(Encoding.UTF8.GetBytes(text));
    }

    static string Snip()
    {
        Rectangle region;
        using (var overlay = new SelectionOverlay()) {
            if (overlay.ShowDialog() != DialogResult.OK) return null;
            region = overlay.RectangleToScreen(overlay.Selection);
        }
        if ((long)region.Width * region.Height > 24000000) return "large";
        DwmFlush();
        using (var bitmap = new Bitmap(region.Width, region.Height, PixelFormat.Format24bppRgb))
        using (var graphics = Graphics.FromImage(bitmap))
        using (var stream = new MemoryStream()) {
            graphics.CopyFromScreen(region.Location, Point.Empty, region.Size);
            bitmap.Save(stream, ImageFormat.Png);
            if (stream.Length > 5 * 1024 * 1024) return "large";
            return "image:" + Convert.ToBase64String(stream.ToArray());
        }
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg != 0x0312) { base.WndProc(ref message); return; }
        if (busy) return;
        busy = true;
        try {
            string result = message.WParam.ToInt32() == 1 ? ReadSelection() : Snip();
            if (result == null) return;
            if (desk != IntPtr.Zero) {
                if (IsIconic(desk)) ShowWindow(desk, 9);
                SetForegroundWindow(desk);
            }
            Console.WriteLine(result);
        } catch (Exception) {
            Console.WriteLine("error");
        } finally {
            busy = false;
        }
    }
}
