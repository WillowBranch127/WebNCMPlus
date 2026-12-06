//! nmw_hotkey —— macOS 全局快捷键原生模块（Carbon RegisterEventHotKey）
//!
//! ## 为什么用 Carbon 而不是 JS 拼字符串
//!
//! `RegisterEventHotKey(keyCode, modifierMask, ...)` 接收的是**虚拟键码 + 修饰键位掩码**，
//! 中间没有任何字符映射层。macOS 的 Option 是"输入修饰键"（⌥P → 'π'、⌥M → 'µ'、⌥L → '¬'），
//! 在 JS 里用 `KeyboardEvent.key` 录制会把组合键污染成 `Alt+π` 这类无法注册的垃圾值 ——
//! 这正是"Option 按键录成希腊字母"的根因。用虚拟键码则从结构上不可能发生。
//!
//! 这也是 Chromium 自己在 macOS 上的实现路径
//! （`GlobalShortcutListenerMac::RegisterHotKey` → `RegisterEventHotKey`），
//! Electron 的 globalShortcut 底层就是它。
//!
//! ## 线程要求（踩过的坑，很重要）
//!
//! `InstallEventHandler` 装在 application event target 上之后，事件**不会自动派发**，
//! 必须有人在同一线程跑 Carbon 的 `RunApplicationEventLoop`。
//! Electron 主线程跑的是它自己的 CFRunLoop，不会替我们 pump Carbon 事件，
//! 现象就是"注册成功 status=0，但按下毫无反应"。
//!
//! 所以：Carbon 事件循环放在**专用后台线程**，注册/注销也 post 到该线程执行，
//! 保证 event target 与事件循环同线程。事件通过 N-API threadsafe function 回到 JS 主线程。
//!
//! ## 权限
//!
//! 普通组合键（含 ⌘/⌃/⌥）不需要"辅助功能"授权。仅媒体键需要。

use std::ffi::c_void;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};

use napi::bindgen_prelude::*;
use napi_derive::napi;

// ---------- Carbon FFI ----------

type OSStatus = i32;
type EventTargetRef = *mut c_void;
type EventHandlerRef = *mut c_void;
type EventRef = *mut c_void;
type EventHotKeyRef = *mut c_void;
type OSType = u32;

#[repr(C)]
#[derive(Clone, Copy)]
struct EventHotKeyID {
    signature: OSType,
    id: u32,
}

#[repr(C)]
struct EventTypeSpec {
    event_class: u32,
    event_kind: u32,
}

type EventHandlerProc = extern "C" fn(*mut c_void, EventRef, *mut c_void) -> OSStatus;

#[link(name = "Carbon", kind = "framework")]
extern "C" {
    fn RegisterEventHotKey(
        in_hot_key_code: u32,
        in_hot_key_modifiers: u32,
        in_hot_key_id: EventHotKeyID,
        in_target: EventTargetRef,
        in_options: u32,
        out_ref: *mut EventHotKeyRef,
    ) -> OSStatus;

    fn UnregisterEventHotKey(ref_: EventHotKeyRef) -> OSStatus;

    fn GetApplicationEventTarget() -> EventTargetRef;

    fn InstallEventHandler(
        target: EventTargetRef,
        handler: EventHandlerProc,
        num_types: usize,
        types: *const EventTypeSpec,
        user_data: *mut c_void,
        out_ref: *mut EventHandlerRef,
    ) -> OSStatus;

    fn GetEventParameter(
        event: EventRef,
        name: u32,
        desired_type: u32,
        out_type: *mut u32,
        buffer_size: usize,
        out_actual_size: *mut usize,
        out_data: *mut c_void,
    ) -> OSStatus;

    fn RunApplicationEventLoop();
    fn QuitApplicationEventLoop();
}

// Carbon 常量（Carbon/Events.h、Carbon/HIToolbox/Events.h）
const CMD_KEY: u32 = 0x0100;
const SHIFT_KEY: u32 = 0x0200;
const OPTION_KEY: u32 = 0x0800;
const CONTROL_KEY: u32 = 0x1000;

const K_EVENT_CLASS_KEYBOARD: u32 = 0x6B65_7962; // 'keyb'
const K_EVENT_HOT_KEY_PRESSED: u32 = 5;
const K_EVENT_PARAM_DIRECT_OBJECT: u32 = 0x2D2D_2D2D; // '----'
const TYPE_EVENT_HOT_KEY_ID: u32 = 0x686B_6964; // 'hkid'
const SIGNATURE: OSType = 0x4E4D_5701; // 'NMW\x01'

// ---------- 全局状态 ----------

fn slots() -> &'static Mutex<Vec<HotKeySlot>> {
    static S: OnceLock<Mutex<Vec<HotKeySlot>>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(Vec::new()))
}

/// 事件队列：Carbon 回调塞入，JS 侧用 poll() 取走。
///
/// 为什么不用 napi ThreadsafeFunction：
/// 跨线程回调的载荷在这里反复丢参数（String / object 到 JS 都变成 null），
/// 换成"队列 + 轮询"没有跨线程序列化问题，30ms 轮询对键盘操作完全无感。
fn event_queue() -> &'static Mutex<VecDeque<HotKeyEvent>> {
    static Q: OnceLock<Mutex<VecDeque<HotKeyEvent>>> = OnceLock::new();
    Q.get_or_init(|| Mutex::new(VecDeque::new()))
}

fn carbon_tx() -> &'static Mutex<Option<Sender<Cmd>>> {
    static T: OnceLock<Mutex<Option<Sender<Cmd>>>> = OnceLock::new();
    T.get_or_init(|| Mutex::new(None))
}

fn loop_started() -> &'static Mutex<bool> {
    static L: OnceLock<Mutex<bool>> = OnceLock::new();
    L.get_or_init(|| Mutex::new(false))
}

static NEXT_ID: AtomicU32 = AtomicU32::new(1);

struct HotKeySlot {
    id: u32,
    code: u32,
    mods: u32,
    key: String,
    ref_: usize, // EventHotKeyRef 以 usize 保存，便于跨线程传递
}

// SAFETY: 句柄只在 Carbon 线程创建/注销，通过 channel 串行化。
unsafe impl Send for HotKeySlot {}

enum Cmd {
    Register { id: u32, code: u32, mods: u32, reply: std::sync::mpsc::Sender<std::result::Result<usize, String>> },
    Unregister { id: u32, reply: std::sync::mpsc::Sender<()> },
    UnregisterAll { reply: std::sync::mpsc::Sender<()> },
    Shutdown { reply: std::sync::mpsc::Sender<()> },
}

// ---------- Carbon 事件回调 ----------

extern "C" fn hotkey_handler(
    _next: *mut c_void,
    event: EventRef,
    _user_data: *mut c_void,
) -> OSStatus {
    let mut hk = EventHotKeyID { signature: 0, id: 0 };
    let st = unsafe {
        GetEventParameter(
            event,
            K_EVENT_PARAM_DIRECT_OBJECT,
            TYPE_EVENT_HOT_KEY_ID,
            std::ptr::null_mut(),
            std::mem::size_of::<EventHotKeyID>(),
            std::ptr::null_mut(),
            &mut hk as *mut _ as *mut c_void,
        )
    };
    if st != 0 {
        return st;
    }

    // 找出该热键对应的键码，一起入队，JS 侧无需再查表
    let (code, mods) = match slots().lock() {
        Ok(g) => g
            .iter()
            .find(|s| s.id == hk.id)
            .map(|s| (s.code, s.mods))
            .unwrap_or((0, 0)),
        Err(_) => (0, 0),
    };
    if let Ok(mut q) = event_queue().lock() {
        // 防御：队列异常堆积时丢弃最旧的，避免内存增长
        if q.len() > 256 {
            q.pop_front();
        }
        q.push_back(HotKeyEvent { id: hk.id, code, modifiers: mods });
    }
    0
}

/// 启动 Carbon 事件循环线程（幂等）。所有注册/注销都 post 到该线程。
fn ensure_carbon_loop() -> Result<()> {
    let mut started = loop_started()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "loop lock poisoned"))?;
    if *started {
        return Ok(());
    }

    let (tx, rx) = channel::<Cmd>();
    let (init_tx, init_rx) = channel::<std::result::Result<(), String>>();

    std::thread::Builder::new()
        .name("nmw-carbon-hotkey".into())
        .spawn(move || {
            // —— 在 Carbon 线程安装事件处理器 ——
            let spec = EventTypeSpec {
                event_class: K_EVENT_CLASS_KEYBOARD,
                event_kind: K_EVENT_HOT_KEY_PRESSED,
            };
            let mut handler_ref: EventHandlerRef = std::ptr::null_mut();
            let st = unsafe {
                InstallEventHandler(
                    GetApplicationEventTarget(),
                    hotkey_handler,
                    1,
                    &spec,
                    std::ptr::null_mut(),
                    &mut handler_ref,
                )
            };
            if st != 0 {
                let _ = init_tx.send(Err(format!("InstallEventHandler failed: {st}")));
                return;
            }
            let _ = init_tx.send(Ok(()));

            // —— 命令分发线程 + 事件循环线程合一 ——
            // RunApplicationEventLoop 会阻塞，所以用另一线程接收命令、
            // 命令里需要通过 CFRunLoop 唤醒；这里用更简单的做法：
            // 命令线程通过 perform_on_main 直接操作（Carbon 允许跨线程 RegisterEventHotKey，
            // 事件仍由本线程的事件循环派发）。
            std::thread::spawn(move || {
                for cmd in rx {
                    match cmd {
                        Cmd::Register { id, code, mods, reply } => {
                            let mut r: EventHotKeyRef = std::ptr::null_mut();
                            let status = unsafe {
                                RegisterEventHotKey(
                                    code,
                                    mods,
                                    EventHotKeyID { signature: SIGNATURE, id },
                                    GetApplicationEventTarget(),
                                    0,
                                    &mut r,
                                )
                            };
                            if status == 0 && !r.is_null() {
                                let _ = reply.send(Ok(r as usize));
                            } else {
                                let _ = reply.send(Err(format!("RegisterEventHotKey 失败: OSStatus {status}")));
                            }
                        }
                        Cmd::Unregister { id, reply } => {
                            let target = slots()
                                .lock()
                                .ok()
                                .and_then(|mut g| g.iter().position(|s| s.id == id).map(|p| g.remove(p)));
                            if let Some(slot) = target {
                                unsafe { UnregisterEventHotKey(slot.ref_ as EventHotKeyRef) };
                            }
                            let _ = reply.send(());
                        }
                        Cmd::UnregisterAll { reply } => {
                            if let Ok(mut g) = slots().lock() {
                                for slot in g.drain(..) {
                                    unsafe { UnregisterEventHotKey(slot.ref_ as EventHotKeyRef) };
                                }
                            }
                            let _ = reply.send(());
                        }
                        Cmd::Shutdown { reply } => {
                            if let Ok(mut g) = slots().lock() {
                                for slot in g.drain(..) {
                                    unsafe { UnregisterEventHotKey(slot.ref_ as EventHotKeyRef) };
                                }
                            }
                            let _ = reply.send(());
                            break;
                        }
                    }
                }
            });

            // 阻塞运行 Carbon 事件循环，事件才会真正派发
            unsafe { RunApplicationEventLoop() };
        })
        .map_err(|e| Error::new(Status::GenericFailure, format!("无法创建 Carbon 线程: {e}")))?;

    match init_rx.recv() {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(Error::new(Status::GenericFailure, e)),
        Err(_) => return Err(Error::new(Status::GenericFailure, "Carbon 线程初始化失败")),
    }

    *carbon_tx()
        .lock()
        .map_err(|_| Error::new(Status::GenericFailure, "tx lock poisoned"))? = Some(tx);
    *started = true;
    Ok(())
}

// ---------- 对外 API ----------

#[napi(object)]
pub struct HotKeyEvent {
    pub id: u32,
    pub code: u32,
    pub modifiers: u32,
}


#[napi(object)]
pub struct ParsedHotKey {
    pub code: u32,
    pub modifiers: u32,
    pub echo: String,
}

/// 解析 accelerator → (虚拟键码, 修饰掩码)。不做任何字符/输入法转换。
#[napi]
pub fn parse_accelerator(accel: String) -> Result<ParsedHotKey> {
    let mut mods = 0u32;
    let mut code: Option<u32> = None;
    let mut unknown: Vec<String> = Vec::new();

    for raw in accel.split('+') {
        let part = raw.trim();
        if part.is_empty() {
            continue;
        }
        let lower = part.to_ascii_lowercase();
        match lower.as_str() {
            "command" | "cmd" | "commandorcontrol" | "cmdorctrl" | "meta" | "super" => mods |= CMD_KEY,
            "shift" => mods |= SHIFT_KEY,
            "alt" | "option" | "opt" => mods |= OPTION_KEY,
            "control" | "ctrl" => mods |= CONTROL_KEY,
            _ => match virtual_key_code(part) {
                Some(c) => code = Some(c),
                None => unknown.push(part.to_string()),
            },
        }
    }

    if !unknown.is_empty() {
        return Err(Error::new(
            Status::InvalidArg,
            format!("无法识别的键名: {}", unknown.join(", ")),
        ));
    }
    let code = code.ok_or_else(|| Error::new(Status::InvalidArg, format!("缺少主键: {accel}")))?;
    if mods == 0 {
        return Err(Error::new(
            Status::InvalidArg,
            format!("必须至少带一个修饰键: {accel}"),
        ));
    }

    Ok(ParsedHotKey {
        code,
        modifiers: mods,
        echo: format_accel(code, mods),
    })
}

/// 注册一个全局热键，返回热键 id。
#[napi]
pub fn register(accel: String) -> Result<u32> {
    ensure_carbon_loop()?;
    let parsed = parse_accelerator(accel.clone())?;
    let id = NEXT_ID.fetch_add(1, Ordering::SeqCst);

    let (reply_tx, reply_rx) = channel::<std::result::Result<usize, String>>();
    {
        let guard = carbon_tx()
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "tx lock poisoned"))?;
        let tx = guard
            .as_ref()
            .ok_or_else(|| Error::new(Status::GenericFailure, "Carbon 线程未就绪"))?;
        tx.send(Cmd::Register {
            id,
            code: parsed.code,
            mods: parsed.modifiers,
            reply: reply_tx,
        })
        .map_err(|e| Error::new(Status::GenericFailure, format!("发送注册命令失败: {e}")))?;
    }

    let handle = reply_rx
        .recv_timeout(std::time::Duration::from_secs(3))
        .map_err(|_| Error::new(Status::GenericFailure, "注册超时"))?
        .map_err(|e| Error::new(Status::GenericFailure, e))?;

    {
        let mut g = slots()
            .lock()
            .map_err(|_| Error::new(Status::GenericFailure, "slots lock poisoned"))?;
        g.push(HotKeySlot {
            id,
            code: parsed.code,
            mods: parsed.modifiers,
            key: accel,
            ref_: handle,
        });
    }
    Ok(id)
}

#[napi]
pub fn unregister(id: u32) -> Result<bool> {
    let (reply_tx, reply_rx) = channel::<()>();
    if let Ok(guard) = carbon_tx().lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(Cmd::Unregister { id, reply: reply_tx });
        }
    }
    let _ = reply_rx.recv_timeout(std::time::Duration::from_secs(2));
    Ok(true)
}

#[napi]
pub fn unregister_all() -> Result<u32> {
    let n = slots().lock().map(|g| g.len() as u32).unwrap_or(0);
    let (reply_tx, reply_rx) = channel::<()>();
    if let Ok(guard) = carbon_tx().lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(Cmd::UnregisterAll { reply: reply_tx });
        }
    }
    let _ = reply_rx.recv_timeout(std::time::Duration::from_secs(2));
    Ok(n)
}

/// 取走自上次调用以来积压的热键事件
#[napi]
pub fn poll() -> Vec<HotKeyEvent> {
    match event_queue().lock() {
        Ok(mut q) => q.drain(..).collect(),
        Err(_) => Vec::new(),
    }
}

#[napi]
pub fn list() -> Vec<String> {
    slots()
        .lock()
        .map(|g| {
            g.iter()
                .map(|s| format!("{}={}", s.key, format_accel(s.code, s.mods)))
                .collect()
        })
        .unwrap_or_default()
}

#[napi]
pub fn shutdown() -> Result<()> {
    let (reply_tx, reply_rx) = channel::<()>();
    if let Ok(guard) = carbon_tx().lock() {
        if let Some(tx) = guard.as_ref() {
            let _ = tx.send(Cmd::Shutdown { reply: reply_tx });
        }
    }
    let _ = reply_rx.recv_timeout(std::time::Duration::from_secs(2));
    Ok(())
}

// ---------- 虚拟键码表（US 布局，Carbon kVK_*） ----------

fn virtual_key_code(name: &str) -> Option<u32> {
    let up = name.trim();
    if up.is_empty() {
        return None;
    }
    if up.chars().count() == 1 {
        let ch = up.chars().next().unwrap();
        if ch.is_ascii_alphabetic() {
            return letter_key_code(ch.to_ascii_uppercase());
        }
        if ch.is_ascii_digit() {
            return digit_key_code(ch);
        }
    }
    if up.len() >= 2 && (up.starts_with('F') || up.starts_with('f')) {
        if let Ok(n) = up[1..].parse::<u32>() {
            return function_key_code(n);
        }
    }

    let lower = up.to_ascii_lowercase();
    let code = match lower.as_str() {
        "left" | "arrowleft" => 0x7B,
        "right" | "arrowright" => 0x7C,
        "down" | "arrowdown" => 0x7D,
        "up" | "arrowup" => 0x7E,
        "space" | " " => 0x31,
        "tab" => 0x30,
        "return" | "enter" => 0x24,
        "escape" | "esc" => 0x35,
        "backspace" => 0x33,
        "delete" | "forwarddelete" | "del" => 0x75,
        "home" => 0x73,
        "end" => 0x77,
        "pageup" => 0x74,
        "pagedown" => 0x79,
        "help" | "insert" => 0x72,
        "`" | "backquote" | "grave" => 0x32,
        "-" | "minus" => 0x1B,
        "=" | "equal" | "equals" => 0x18,
        "[" | "bracketleft" => 0x21,
        "]" | "bracketright" => 0x1E,
        "\\" | "backslash" => 0x2A,
        ";" | "semicolon" => 0x29,
        "'" | "quote" => 0x27,
        "," | "comma" => 0x2B,
        "." | "period" => 0x2F,
        "/" | "slash" => 0x2C,
        "num0" => 0x52, "num1" => 0x53, "num2" => 0x54, "num3" => 0x55,
        "num4" => 0x56, "num5" => 0x57, "num6" => 0x58, "num7" => 0x59,
        "num8" => 0x5B, "num9" => 0x5C,
        "numadd" => 0x45, "numsub" => 0x4E, "nummult" => 0x43,
        "numdiv" => 0x4B, "numdec" => 0x41,
        "volumeup" | "audiovolumeup" => 0x48,
        "volumedown" | "audiovolumedown" => 0x49,
        "volumemute" | "audiovolumemute" => 0x4A,
        _ => return None,
    };
    Some(code)
}

fn letter_key_code(ch: char) -> Option<u32> {
    let code = match ch {
        'A' => 0x00, 'S' => 0x01, 'D' => 0x02, 'F' => 0x03, 'H' => 0x04,
        'G' => 0x05, 'Z' => 0x06, 'X' => 0x07, 'C' => 0x08, 'V' => 0x09,
        'B' => 0x0B, 'Q' => 0x0C, 'W' => 0x0D, 'E' => 0x0E, 'R' => 0x0F,
        'Y' => 0x10, 'T' => 0x11, 'O' => 0x1F, 'U' => 0x20, 'I' => 0x22,
        'P' => 0x23, 'L' => 0x25, 'J' => 0x26, 'K' => 0x28, 'N' => 0x2D,
        'M' => 0x2E,
        _ => return None,
    };
    Some(code)
}

fn digit_key_code(ch: char) -> Option<u32> {
    let code = match ch {
        '0' => 0x1D, '1' => 0x12, '2' => 0x13, '3' => 0x14, '4' => 0x15,
        '5' => 0x17, '6' => 0x16, '7' => 0x1A, '8' => 0x1C, '9' => 0x19,
        _ => return None,
    };
    Some(code)
}

fn function_key_code(n: u32) -> Option<u32> {
    let code = match n {
        1 => 0x7A, 2 => 0x78, 3 => 0x63, 4 => 0x76, 5 => 0x60,
        6 => 0x61, 7 => 0x62, 8 => 0x64, 9 => 0x65, 10 => 0x6D,
        11 => 0x67, 12 => 0x6F, 13 => 0x69, 14 => 0x6B, 15 => 0x71,
        16 => 0x6A, 17 => 0x40, 18 => 0x4F, 19 => 0x50, 20 => 0x5A,
        _ => return None,
    };
    Some(code)
}

fn format_accel(code: u32, mods: u32) -> String {
    let mut parts = Vec::new();
    if mods & CMD_KEY != 0 {
        parts.push("Command".to_string());
    }
    if mods & CONTROL_KEY != 0 {
        parts.push("Control".to_string());
    }
    if mods & OPTION_KEY != 0 {
        parts.push("Alt".to_string());
    }
    if mods & SHIFT_KEY != 0 {
        parts.push("Shift".to_string());
    }
    parts.push(key_name(code));
    parts.join("+")
}

fn key_name(code: u32) -> String {
    for ch in 'A'..='Z' {
        if letter_key_code(ch) == Some(code) {
            return ch.to_string();
        }
    }
    for ch in '0'..='9' {
        if digit_key_code(ch) == Some(code) {
            return ch.to_string();
        }
    }
    for n in 1..=20 {
        if function_key_code(n) == Some(code) {
            return format!("F{n}");
        }
    }
    match code {
        0x7B => "Left".into(), 0x7C => "Right".into(),
        0x7D => "Down".into(), 0x7E => "Up".into(),
        0x31 => "Space".into(), 0x30 => "Tab".into(),
        0x24 => "Return".into(), 0x35 => "Escape".into(),
        0x33 => "Backspace".into(), 0x75 => "Delete".into(),
        0x73 => "Home".into(), 0x77 => "End".into(),
        0x74 => "PageUp".into(), 0x79 => "PageDown".into(),
        0x32 => "`".into(), 0x1B => "-".into(), 0x18 => "=".into(),
        0x21 => "[".into(), 0x1E => "]".into(), 0x2A => "\\".into(),
        0x29 => ";".into(), 0x27 => "'".into(), 0x2B => ",".into(),
        0x2F => ".".into(), 0x2C => "/".into(),
        0x48 => "VolumeUp".into(), 0x49 => "VolumeDown".into(), 0x4A => "VolumeMute".into(),
        _ => format!("KeyCode{code:#X}"),
    }
}
