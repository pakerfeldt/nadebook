// Films one window to an H.264 MP4 with what Windows has built in: Windows.Graphics.Capture for the pictures,
// Media Foundation for the file. Needs Windows 10 version 1903 or newer. nadebook.ps1 compiles this on the PC
// when it starts, with the compiler that comes with Windows: C# 5 at most, and plain ASCII.
//
// Everything runs on a thread of its own, so pressing F5 never waits for it. It tries each graphics card with its
// own encoder and then Windows' software encoder, until one works, and starts with that one the next time.
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.WindowsRuntime;
using System.Threading;
using Windows.Graphics.Capture;
using Windows.Graphics.DirectX;
using Windows.Graphics.DirectX.Direct3D11;

public class NbRecorder {
  // --- COM calls by their place in the interface's table ---
  static T Fn<T>(IntPtr o, int slot) { return (T)(object)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(Marshal.ReadIntPtr(o), slot * IntPtr.Size), typeof(T)); }
  static void Ok(int hr, string what) { if (hr < 0) throw new Exception(what + " 0x" + hr.ToString("X8")); }
  static void Free(ref IntPtr p) { if (p != IntPtr.Zero) Marshal.Release(p); p = IntPtr.Zero; }
  delegate int F0(IntPtr o);
  delegate int FInt(IntPtr o, int a);
  delegate int FLong(IntPtr o, long a);
  delegate int FPtr(IntPtr o, IntPtr a);
  delegate int FPtrInt(IntPtr o, IntPtr a, int b);
  delegate int FOutInt(IntPtr o, out int a);
  delegate int FIntOut(IntPtr o, int a, out IntPtr b);
  delegate int FPtrOutInt(IntPtr o, IntPtr a, out int b);
  delegate int FIntPtr(IntPtr o, int a, IntPtr b);
  delegate int FIntPtrPtr(IntPtr o, int a, IntPtr b, IntPtr c);
  delegate int FSetInt(IntPtr o, ref Guid k, int v);
  delegate int FSetLong(IntPtr o, ref Guid k, long v);
  delegate int FSetGuid(IntPtr o, ref Guid k, ref Guid v);
  delegate int FSetPtr(IntPtr o, ref Guid k, IntPtr v);
  delegate int FGuidOut(IntPtr o, ref Guid k, out IntPtr v);
  delegate void V0(IntPtr o);
  delegate void VInt(IntPtr o, int a);
  delegate void VDraw(IntPtr o, int count, int start);
  delegate void VShader(IntPtr o, IntPtr shader, IntPtr a, int b);
  delegate void VList(IntPtr o, int start, int n, ref IntPtr item);
  delegate void VTarget(IntPtr o, int n, ref IntPtr view, IntPtr depth);
  delegate void VView(IntPtr o, int n, ref Viewport v);
  delegate IntPtr PGet(IntPtr o);
  delegate int FTex(IntPtr o, ref TexDesc d, IntPtr data, out IntPtr t);
  delegate int FView(IntPtr o, IntPtr res, IntPtr desc, out IntPtr view);
  delegate int FTarget(IntPtr o, IntPtr res, ref TargetDesc desc, out IntPtr view);
  delegate int FShader(IntPtr o, IntPtr code, IntPtr size, IntPtr link, out IntPtr shader);
  delegate int FSampler(IntPtr o, ref SamplerDesc d, out IntPtr s);
  [StructLayout(LayoutKind.Sequential)] struct TexDesc { public int W, H, Mips, Array, Format, Samples, Quality, Usage, Bind, Cpu, Misc; }
  [StructLayout(LayoutKind.Sequential)] struct TargetDesc { public int Format, Dimension, Mip, x, y; }
  [StructLayout(LayoutKind.Sequential)] struct SamplerDesc { public int Filter, U, V, W; public float Bias; public int Aniso, Compare; public float b0, b1, b2, b3, Min, Max; }
  [StructLayout(LayoutKind.Sequential)] struct Viewport { public float X, Y, W, H, Near, Far; }
  delegate int FTransform(IntPtr o, int stream, int i, out Guid cat, out IntPtr t);
  delegate int FGetPtr(IntPtr o, out IntPtr a);
  delegate int FGetString(IntPtr o, ref Guid k, out IntPtr text, out int len);
  delegate int FDesc(IntPtr o, out AdapterDesc d);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct AdapterDesc { [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Name; public uint Vendor, DeviceId, SubSys, Revision; public UIntPtr Memory, System, Shared; public long Luid; public uint Flags; }
  [ComImport, Guid("3628E81B-3CAC-4C60-B7F4-23CE0E0C3356"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IItemInterop { IntPtr CreateForWindow(IntPtr window, ref Guid iid); }
  [DllImport("dxgi.dll")] static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);
  [DllImport("d3d11.dll")] static extern int D3D11CreateDevice(IntPtr adapter, int type, IntPtr sw, uint flags, IntPtr levels, uint n, uint sdk, out IntPtr dev, out int level, out IntPtr ctx);
  [DllImport("d3d11.dll")] static extern int CreateDirect3D11DeviceFromDXGIDevice(IntPtr dxgi, out IntPtr dev);
  [DllImport("d3dcompiler_47.dll", CharSet = CharSet.Ansi)] static extern int D3DCompile(byte[] src, IntPtr size, string name, IntPtr defines, IntPtr include, string entry, string target, int f1, int f2, out IntPtr code, out IntPtr errors);
  [DllImport("mfplat.dll")] static extern int MFStartup(int version, int flags);
  [DllImport("mfplat.dll")] static extern int MFCreateAttributes(out IntPtr a, int n);
  [DllImport("mfplat.dll")] static extern int MFCreateMediaType(out IntPtr t);
  [DllImport("mfplat.dll")] static extern int MFCreateSample(out IntPtr s);
  [DllImport("mfplat.dll")] static extern int MFCreateDXGIDeviceManager(out int token, out IntPtr m);
  [DllImport("mfplat.dll")] static extern int MFCreateDXGISurfaceBuffer(ref Guid iid, IntPtr texture, int sub, bool bottomUp, out IntPtr buffer);
  [DllImport("mfreadwrite.dll", CharSet = CharSet.Unicode)] static extern int MFCreateSinkWriterFromURL(string url, IntPtr stream, IntPtr attributes, out IntPtr writer);

  static void Set(IntPtr o, string key, int v) { Guid k = new Guid(key); Ok(Fn<FSetInt>(o, 21)(o, ref k, v), "set"); }
  static void Set(IntPtr o, string key, int hi, int lo) { Guid k = new Guid(key); Ok(Fn<FSetLong>(o, 22)(o, ref k, ((long)hi << 32) | (uint)lo), "set"); }
  static void Set(IntPtr o, string key, string v) { Guid k = new Guid(key), g = new Guid(v); Ok(Fn<FSetGuid>(o, 24)(o, ref k, ref g), "set"); }
  static void Set(IntPtr o, string key, IntPtr v) { Guid k = new Guid(key); Ok(Fn<FSetPtr>(o, 27)(o, ref k, v), "set"); }

  // One small picture for the encoder: its brightness and its colour are drawn separately.
  class Small { public IntPtr Tex, Luma, Chroma; }
  class Held { public Small Pic; public IntPtr Sample; }
  readonly Stack<Small> free = new Stack<Small>();
  IntPtr threads, vs, psLuma, psChroma, sampler; int outW, outH;

  // Shrinks with a bicubic filter over all the pixels. The encoder's own scaler takes the colour from single
  // pixels, and then thin coloured lines, such as the crosshair, turn grey.
  const string Hlsl = @"
Texture2D src : register(t0); SamplerState smp : register(s0);
static const float2 S = float2(SRCW, SRCH), D = float2(DSTW, DSTH);
float4 vs(uint i : SV_VertexID) : SV_Position { return float4(i == 1 ? 3 : -1, i == 2 ? -3 : 1, 0, 1); }
float w(float x) { x = abs(x); return x < 1 ? (1.5 * x - 2.5) * x * x + 1 : x < 2 ? ((-0.5 * x + 2.5) * x - 4) * x + 2 : 0; }
float3 pick(float2 at, float2 scale) {
  float2 st = max(scale * 4 / 6, 1), base = floor(at / st - 0.5) + 0.5; float3 sum = 0; float all = 0;
  for (int y = -3; y <= 3; y++) for (int x = -3; x <= 3; x++) {
    float2 p = (base + float2(x, y)) * st, d = (p - at) / max(scale, 1); float k = w(d.x) * w(d.y);
    sum += k * src.SampleLevel(smp, p / S, 0).rgb; all += k;
  }
  return saturate(sum / all);
}
float luma(float4 p : SV_Position) : SV_Target { return 16 / 255.0 + 219 / 255.0 * dot(pick(p.xy * S / D, S / D), float3(0.2126, 0.7152, 0.0722)); }
float2 chroma(float4 p : SV_Position) : SV_Target {
  float2 q = p.xy * 2; q.x -= 0.5;
  float3 c = pick(q * S / D, 2 * S / D); float y = dot(c, float3(0.2126, 0.7152, 0.0722));
  return 128 / 255.0 + 224 / 255.0 * float2((c.b - y) / 1.8556, (c.r - y) / 1.5748);
}";

  IntPtr Shader(string entry, string target, int slot, int w, int h) {
    string t = Hlsl.Replace("SRCW", w.ToString()).Replace("SRCH", h.ToString()).Replace("DSTW", outW.ToString()).Replace("DSTH", outH.ToString());
    byte[] b = System.Text.Encoding.ASCII.GetBytes(t); IntPtr code, err, sh;
    int hr = D3DCompile(b, new IntPtr(b.Length), null, IntPtr.Zero, IntPtr.Zero, entry, target, 0x8000, 0, out code, out err);
    if (hr < 0) throw new Exception("shader: " + (err == IntPtr.Zero ? hr.ToString("X8") : Marshal.PtrToStringAnsi(Fn<PGet>(err, 3)(err))));
    Free(ref err);
    Ok(Fn<FShader>(dev, slot)(dev, Fn<PGet>(code, 3)(code), Fn<PGet>(code, 4)(code), IntPtr.Zero, out sh), "shader"); Free(ref code);
    return sh;
  }

  Small NewSmall() {
    TexDesc d = new TexDesc(); d.W = outW; d.H = outH; d.Mips = d.Array = d.Samples = 1; d.Format = 103; d.Bind = 0x28;
    Small p = new Small(); Ok(Fn<FTex>(dev, 5)(dev, ref d, IntPtr.Zero, out p.Tex), "small picture");
    TargetDesc v = new TargetDesc(); v.Dimension = 4;
    v.Format = 61; Ok(Fn<FTarget>(dev, 9)(dev, p.Tex, ref v, out p.Luma), "luma");
    v.Format = 49; Ok(Fn<FTarget>(dev, 9)(dev, p.Tex, ref v, out p.Chroma), "chroma");
    return p;
  }

  void Shrink(IntPtr tex, Small to) {
    IntPtr view, none = IntPtr.Zero; Ok(Fn<FView>(dev, 7)(dev, tex, IntPtr.Zero, out view), "view");
    Fn<V0>(threads, 3)(threads);     // the encoder uses the same device
    try {
      Fn<VInt>(ctx, 24)(ctx, 4); Fn<VShader>(ctx, 11)(ctx, vs, IntPtr.Zero, 0);
      Fn<VList>(ctx, 10)(ctx, 0, 1, ref sampler); Fn<VList>(ctx, 8)(ctx, 0, 1, ref view);
      for (int i = 0; i < 2; i++) {
        Viewport v = new Viewport(); v.W = outW >> i; v.H = outH >> i; v.Far = 1;
        IntPtr target = i == 0 ? to.Luma : to.Chroma;
        Fn<VTarget>(ctx, 33)(ctx, 1, ref target, IntPtr.Zero); Fn<VView>(ctx, 44)(ctx, 1, ref v);
        Fn<VShader>(ctx, 9)(ctx, i == 0 ? psLuma : psChroma, IntPtr.Zero, 0); Fn<VDraw>(ctx, 13)(ctx, 3, 0);
      }
      Fn<VTarget>(ctx, 33)(ctx, 1, ref none, IntPtr.Zero); Fn<VList>(ctx, 8)(ctx, 0, 1, ref none); Fn<V0>(ctx, 111)(ctx);
    } finally { Fn<V0>(threads, 4)(threads); Free(ref view); }
  }
  readonly object gate = new object();
  readonly Queue<Direct3D11CaptureFrame> queue = new Queue<Direct3D11CaptureFrame>();
  readonly List<Held> held = new List<Held>();
  readonly AutoResetEvent ready = new AutoResetEvent(false);
  volatile bool stopping, broken;
  long next = -1, first = -1, step;
  IntPtr dev, ctx, manager, writer; IDirect3DDevice device; Direct3D11CaptureFramePool pool; GraphicsCaptureSession session; Thread thread;
  public int Frames, Dropped; public string Error = "", Size = "", Card = "", Encoder = "", Tried = "";
  public volatile bool Finished;
  static int works;     // the attempt that worked last time

  // All real graphics cards, the one with the most memory of its own first: games usually run on that one.
  static List<KeyValuePair<AdapterDesc, IntPtr>> Cards() {
    Guid g = new Guid("770aae78-f26f-4dba-a829-253c83d1b387"); IntPtr fac, a;
    List<KeyValuePair<AdapterDesc, IntPtr>> all = new List<KeyValuePair<AdapterDesc, IntPtr>>();
    Ok(CreateDXGIFactory1(ref g, out fac), "dxgi");
    for (int n = 0; Fn<FIntOut>(fac, 12)(fac, n, out a) == 0; n++) {
      AdapterDesc d; Fn<FDesc>(a, 10)(a, out d);
      if ((d.Flags & 2) == 0) all.Add(new KeyValuePair<AdapterDesc, IntPtr>(d, a)); else Free(ref a);
    }
    Free(ref fac);
    all.Sort(delegate(KeyValuePair<AdapterDesc, IntPtr> x, KeyValuePair<AdapterDesc, IntPtr> y) { return y.Key.Memory.ToUInt64().CompareTo(x.Key.Memory.ToUInt64()); });
    return all;
  }
  public static string[] CardNames() {
    List<string> names = new List<string>();
    foreach (KeyValuePair<AdapterDesc, IntPtr> c in Cards()) { names.Add(c.Key.Name); Marshal.Release(c.Value); }
    return names.ToArray();
  }
  IntPtr Adapter(int pick) {
    IntPtr mine = IntPtr.Zero; int n = 0;
    foreach (KeyValuePair<AdapterDesc, IntPtr> c in Cards()) { if (n++ == pick) { mine = c.Value; Card = c.Key.Name; } else Marshal.Release(c.Value); }
    return mine;
  }

  // Which encoder Windows chose, for the log.
  string EncoderName() {
    Guid ex = new Guid("588d72ab-5bc1-496a-8714-b70617141b25"), cat; IntPtr w, t, a; string found = "";
    if (Marshal.QueryInterface(writer, ref ex, out w) < 0) return "?";
    for (int i = 0; i < 4 && Fn<FTransform>(w, 14)(w, 0, i, out cat, out t) >= 0; i++) {
      string kind = cat == new Guid("f79eac7d-e545-4387-bdee-d647d7bde42a") ? "encoder" : "converter", how = "software";
      if (Fn<FGetPtr>(t, 8)(t, out a) >= 0 && a != IntPtr.Zero) {
        Guid url = new Guid("2fb866ac-b078-4942-ab6c-003d05cda674"), vendor = new Guid("3aecb0cc-035b-4bcc-8185-2b8d551ef3af"); IntPtr p; int len;
        if (Fn<FGetString>(a, 13)(a, ref url, out p, out len) >= 0) { how = "hardware"; Marshal.FreeCoTaskMem(p); }
        if (Fn<FGetString>(a, 13)(a, ref vendor, out p, out len) >= 0) { how += " " + Marshal.PtrToStringUni(p); Marshal.FreeCoTaskMem(p); }
        Free(ref a);
      }
      found += (found == "" ? "" : ", ") + kind + " " + how; Free(ref t);
    }
    Free(ref w); return found;
  }

  IntPtr VideoType(string sub, int w, int h, int fps) {
    IntPtr t; Ok(MFCreateMediaType(out t), "type");
    Set(t, "48eba18e-f8c9-4687-bf11-0a74c9f96a8f", "73646976-0000-0010-8000-00AA00389B71");
    Set(t, "f7e34c9a-42e8-4714-b74b-cb29d72c35e5", sub);
    Set(t, "e2724bb8-e676-4806-b4b2-a8d6efb44ccd", 2);
    Set(t, "1652c33d-d6b2-4012-b834-72030849a37d", w, h);
    Set(t, "c459a2e8-3d2c-4e44-b132-fee5156c7bb0", fps, 1);
    Set(t, "c6376a1e-8d0a-4027-be45-6d9a0ad39bb6", 1, 1);
    Set(t, "c21b8ee5-b956-4071-8daf-325edf5cab11", 2);     // the colours are BT.709, 16 to 235
    Set(t, "3e23d450-2c75-4d25-a00e-b91670d12327", 1);
    Set(t, "dbfbe4d7-0740-4ee0-8192-850ab0e21935", 2);
    Set(t, "5fb0fce9-be5c-4935-a811-ec838f8eed93", 5);
    return t;
  }

  public void Start(long window, string path, int height, int fps, int bitrate) {
    thread = new Thread(delegate() { Run(window, path, height, fps, bitrate); });
    thread.IsBackground = true; thread.Start();
  }
  /// Stops filming; the file is ready once Finished is true. No clip if Error isn't empty then.
  public void Stop() { stopping = true; ready.Set(); }

  void Run(long window, string path, int height, int fps, int bitrate) {
    try {
      int cards = Math.Max(1, CardNames().Length), all = cards * 2, start = works;
      for (int n = 0; n < all && !stopping; n++) {
        int a = (start + n) % all;
        Error = ""; Frames = 0; next = first = -1; broken = false;
        try {
          // Without a card's encoder the processor does the work, next to the game: a smaller picture then.
          if (a < cards) Open(window, path, height, fps, bitrate, a % cards, true);
          else Open(window, path, Math.Min(height, 720), fps, Math.Min(bitrate, 4500000), a % cards, false);
          Write();
        }
        catch (Exception e) { Error = e.Message; }
        Close();
        Error = string.Join(" ", Error.Split((char[])null, StringSplitOptions.RemoveEmptyEntries));
        Tried += (Tried == "" ? "" : "; ") + Card + (a < cards ? "" : " (software)") + ": " + (Error == "" ? "ok, " + Encoder : Error);
        if (Error == "" || Frames > 30) { if (Error == "") works = a; break; }     // broke off later on: the start is lost
      }
      if (Error == "" && Frames == 0) Error = "no pictures";
    } catch (Exception e) { Error = e.Message; }
    Finished = true;
  }

  void Open(long window, string path, int height, int fps, int bitrate, int cardNo, bool hardware) {
    step = TimeSpan.TicksPerSecond / fps;
    IntPtr p, dxgi, rt, attrs, tin, tout, card = Adapter(cardNo); int level, token, stream;
    Ok(D3D11CreateDevice(card, card == IntPtr.Zero ? 1 : 0, IntPtr.Zero, 0x820, IntPtr.Zero, 0, 7, out dev, out level, out ctx), "d3d11"); Free(ref card);
    Guid g = new Guid("9B7E4E00-342C-4106-A19F-4F2704F689F0"); Ok(Marshal.QueryInterface(ctx, ref g, out p), "threads"); Fn<FInt>(p, 5)(p, 1); threads = p;
    g = new Guid("54ec77fa-1377-44e6-8c32-88fd5f44c84c"); Ok(Marshal.QueryInterface(dev, ref g, out dxgi), "device");
    Fn<FInt>(dxgi, 10)(dxgi, 7);     // ahead of the game's own work, which fills the card
    Ok(CreateDirect3D11DeviceFromDXGIDevice(dxgi, out rt), "winrt device"); Free(ref dxgi);
    device = (IDirect3DDevice)Marshal.GetObjectForIUnknown(rt); Free(ref rt);

    Guid iid = new Guid("79C3F95B-31F7-4EC2-A464-632EF5D30760");
    p = ((IItemInterop)WindowsRuntimeMarshal.GetActivationFactory(typeof(GraphicsCaptureItem))).CreateForWindow(new IntPtr(window), ref iid);
    GraphicsCaptureItem item = (GraphicsCaptureItem)Marshal.GetObjectForIUnknown(p); Free(ref p);
    int w = item.Size.Width & ~1, h = item.Size.Height & ~1; if (w < 64 || h < 64) throw new Exception("the window is too small"); if (height > h) height = h; height &= ~1;
    int width = (int)Math.Round((double)w * height / h / 2) * 2; Size = w + "x" + h + " to " + width + "x" + height;     // keeps 4:3 and 21:9 as they are

    outW = width; outH = height;
    vs = Shader("vs", "vs_4_0", 12, w, h); psLuma = Shader("luma", "ps_4_0", 15, w, h); psChroma = Shader("chroma", "ps_4_0", 15, w, h);
    SamplerDesc sd = new SamplerDesc(); sd.Filter = 0x15; sd.U = sd.V = sd.W = 3; sd.Compare = 1; sd.Aniso = 1; sd.Max = 1000;
    Ok(Fn<FSampler>(dev, 23)(dev, ref sd, out sampler), "sampler");
    for (int i = 0; i < 6; i++) free.Push(NewSmall());

    Ok(MFStartup(0x20070, 1), "media foundation");
    Ok(MFCreateDXGIDeviceManager(out token, out manager), "manager"); Ok(Fn<FPtrInt>(manager, 7)(manager, dev, token), "manager device");
    Ok(MFCreateAttributes(out attrs, 3), "attributes");
    Set(attrs, "a634a91c-822b-41b9-a494-4de4643612b0", hardware ? 1 : 0);
    Set(attrs, "ec822da2-e1e9-4b29-a0d8-563c719f5269", manager);
    Ok(MFCreateSinkWriterFromURL(path, IntPtr.Zero, attrs, out writer), "file"); Free(ref attrs);
    tout = VideoType("34363248-0000-0010-8000-00AA00389B71", width, height, fps);
    Set(tout, "20332624-fb0d-4d9e-bd0d-cbf6786c102e", bitrate);
    Set(tout, "ad76a80b-2d5c-4e0b-b375-64e520137036", 100);
    Ok(Fn<FPtrOutInt>(writer, 3)(writer, tout, out stream), "output"); Free(ref tout);
    tin = VideoType("3231564E-0000-0010-8000-00AA00389B71", width, height, fps);
    // Without a peak some encoders (AMD) use twice the bitrate asked for. Not every encoder takes these.
    IntPtr rate; Ok(MFCreateAttributes(out rate, 3), "rate");
    Set(rate, "1c0608e9-370c-4710-8a58-cb6181c42423", 1); Set(rate, "f7222374-2144-4815-b550-a37f8e12ee52", bitrate); Set(rate, "9651eae4-39b9-4ebf-85ef-d7f444ec7465", bitrate * 3 / 2);
    int hr = Fn<FIntPtrPtr>(writer, 4)(writer, 0, tin, rate); Free(ref rate);
    if (hr < 0) Ok(Fn<FIntPtrPtr>(writer, 4)(writer, 0, tin, IntPtr.Zero), "input");
    Free(ref tin);
    Ok(Fn<F0>(writer, 5)(writer), "begin"); Encoder = EncoderName();

    pool = Direct3D11CaptureFramePool.CreateFreeThreaded(device, DirectXPixelFormat.B8G8R8A8UIntNormalized, 14, item.Size);
    pool.FrameArrived += Arrived;
    session = pool.CreateCaptureSession(item);
    Option("IsCursorCaptureEnabled", false);
    Option("IsBorderRequired", false);                             // Windows 10 always shows a border
    Option("MinUpdateInterval", TimeSpan.FromMilliseconds(4));     // otherwise Windows 11 gives at most 60 a second, unevenly
    session.StartCapture();
  }

  // Newer Windows versions only: looked up when it runs, so it also compiles on older ones.
  void Option(string name, object value) {
    try { System.Reflection.PropertyInfo p = typeof(GraphicsCaptureSession).GetProperty(name); if (p != null) p.SetValue(session, value, null); } catch { }
  }

  void Arrived(Direct3D11CaptureFramePool sender, object args) {
    Direct3D11CaptureFrame f = sender.TryGetNextFrame();
    if (f == null) return;
    long t = f.SystemRelativeTime.Ticks;
    lock (gate) {
      if (stopping || broken || t < next - 20000) { f.Dispose(); return; }
      if (queue.Count >= 6) { Dropped++; f.Dispose(); return; }
      next = next < 0 || t - next > step ? t + step : next + step;
      queue.Enqueue(f);
    }
    ready.Set();
  }

  // Gives back the pictures the encoder is done with: only our own reference to the sample is left.
  void Sweep(bool all) {
    for (int i = held.Count - 1; i >= 0; i--) {
      Marshal.AddRef(held[i].Sample);
      if (Marshal.Release(held[i].Sample) > 1 && !all) continue;
      Marshal.Release(held[i].Sample); free.Push(held[i].Pic); held.RemoveAt(i);
    }
  }

  void Write() {
    try {
      Guid access = new Guid("A9B3D012-3DF2-4EE3-B8D1-8695F457D3C1"), tex = new Guid("6f15aaf2-d208-4e89-9ab4-489535d34f9c");
      while (true) {
        Direct3D11CaptureFrame f = null;
        lock (gate) { if (queue.Count > 0) f = queue.Dequeue(); }
        if (f == null) { if (stopping) break; ready.WaitOne(50); Sweep(false); continue; }
        IntPtr u = Marshal.GetIUnknownForObject(f.Surface), acc, t, buf, sample; int len;
        Ok(Marshal.QueryInterface(u, ref access, out acc), "surface"); Free(ref u);
        Ok(Fn<FGuidOut>(acc, 3)(acc, ref tex, out t), "texture"); Free(ref acc);
        Small pic = free.Count > 0 ? free.Pop() : NewSmall(); Shrink(t, pic); Free(ref t);
        long at = f.SystemRelativeTime.Ticks; if (first < 0) first = at; f.Dispose();
        Ok(MFCreateDXGISurfaceBuffer(ref tex, pic.Tex, 0, false, out buf), "buffer");
        Fn<FOutInt>(buf, 7)(buf, out len); Fn<FInt>(buf, 6)(buf, len);
        Ok(MFCreateSample(out sample), "sample"); Ok(Fn<FPtr>(sample, 42)(sample, buf), "add"); Free(ref buf);
        Fn<FLong>(sample, 36)(sample, at - first); Fn<FLong>(sample, 38)(sample, step);
        Held x = new Held(); x.Pic = pic; x.Sample = sample; held.Add(x);
        Ok(Fn<FIntPtr>(writer, 6)(writer, 0, sample), "write");
        Frames++; Sweep(false);
      }
    } catch (Exception e) { Error = e.Message; }
  }

  // Finishes the file and lets go of everything, however far Open got.
  void Close() {
    broken = true;
    try { if (session != null) session.Dispose(); } catch { }
    try { if (pool != null) pool.Dispose(); } catch { }
    session = null; pool = null;
    if (writer != IntPtr.Zero && Frames > 0) { int hr = Fn<F0>(writer, 11)(writer); if (hr < 0 && Error == "") Error = "finish 0x" + hr.ToString("X8"); }
    Free(ref writer); Sweep(true);
    lock (gate) { while (queue.Count > 0) queue.Dequeue().Dispose(); }
    while (free.Count > 0) { Small p = free.Pop(); Free(ref p.Luma); Free(ref p.Chroma); Free(ref p.Tex); }
    Free(ref vs); Free(ref psLuma); Free(ref psChroma); Free(ref sampler); Free(ref threads); Free(ref manager);
    try { if (device != null) device.Dispose(); } catch { }
    device = null; Free(ref ctx); Free(ref dev);
  }
}
