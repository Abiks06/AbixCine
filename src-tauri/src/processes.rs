//! The FFmpeg and ffprobe processes: finding the tools, starting them, and ending only our own.

use super::*;

/// The FFmpeg and ffprobe processes running now. Windows gives a pid to another program as soon as
/// nothing holds on to the process that had it, so each is kept with a handle of ours: while a pid is
/// in here, it is still our process.
pub(crate) static ACTIVE_MEDIA: OnceLock<Mutex<HashMap<u32, ChildHandle>>> = OnceLock::new();

#[cfg(windows)]
pub(crate) type ChildHandle = Option<std::os::windows::io::OwnedHandle>;
#[cfg(not(windows))]
pub(crate) type ChildHandle = ();

pub(crate) fn active_media() -> std::sync::MutexGuard<'static, HashMap<u32, ChildHandle>> {
    ACTIVE_MEDIA.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap_or_else(|e| e.into_inner())
}

/// Ends one of our own processes. Does nothing once it is no longer registered: it has exited, and
/// its pid may belong to another program by now.
pub(crate) fn terminate_pid(pid: u32) {
    if let Some(process) = active_media().get(&pid) {
        terminate_child(process);
    }
}

pub(crate) fn terminate_child(process: &ChildHandle) {
    #[cfg(windows)]
    if let Some(process) = process {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Threading::TerminateProcess;
        let _ = unsafe { TerminateProcess(HANDLE(process.as_raw_handle()), 1) };
    }
    #[cfg(not(windows))]
    let _ = process;
}

pub(crate) struct ActivePidGuard(pub(crate) u32);

impl ActivePidGuard {
    /// Register before anyone else can learn the pid: until then `terminate_pid` does nothing.
    pub(crate) fn new(child: &std::process::Child) -> Self {
        #[cfg(windows)]
        let process = {
            use std::os::windows::io::AsHandle;
            child.as_handle().try_clone_to_owned().ok()
        };
        #[cfg(not(windows))]
        let process = ();
        active_media().insert(child.id(), process);
        Self(child.id())
    }
}

pub(crate) fn platform_tool_name(name: &str) -> String {
    let base = name.strip_suffix(".exe").unwrap_or(name);
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

pub(crate) fn resolve_tool_in_dirs_and_path(
    bin_name: &str,
    bundle_dirs: &[PathBuf],
    path_env: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    for dir in bundle_dirs {
        let candidate = dir.join(bin_name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    if let Some(paths) = path_env {
        for dir in std::env::split_paths(paths) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

pub(crate) fn bundled_ffmpeg_dirs(app: &tauri::AppHandle) -> Vec<PathBuf> {
    if cfg!(debug_assertions) {
        vec![PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("resources").join("ffmpeg")]
    } else {
        match app.path().resource_dir() {
            Ok(res) => vec![res.join("ffmpeg"), res.join("resources").join("ffmpeg")],
            Err(_) => Vec::new(),
        }
    }
}

pub(crate) fn ffmpeg_tool(app: &tauri::AppHandle, name: &str) -> Result<PathBuf, String> {
    let bin_name = platform_tool_name(name);
    let bundle_dirs = bundled_ffmpeg_dirs(app);
    let path_env = std::env::var_os("PATH");
    resolve_tool_in_dirs_and_path(&bin_name, &bundle_dirs, path_env.as_deref())
        .ok_or_else(|| format!("Bundled media tool is missing: {bin_name}"))
}

pub(crate) fn ffprobe_tool(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    ffmpeg_tool(app, "ffprobe")
}

pub(crate) fn background_command(program: &Path) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

pub(crate) fn run_background_output(cmd: &mut std::process::Command) -> std::io::Result<std::process::Output> {
    use std::process::Stdio;
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let _guard = ActivePidGuard::new(&child);
    child.wait_with_output()
}

/// Playback took a pre-warm over: give its FFmpeg back normal priority.
pub(crate) fn raise_process_priority(pid: u32) {
    #[cfg(windows)]
    if let Some(Some(process)) = active_media().get(&pid) {
        use std::os::windows::io::AsRawHandle;
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::System::Threading::{SetPriorityClass, NORMAL_PRIORITY_CLASS};
        let _ = unsafe { SetPriorityClass(HANDLE(process.as_raw_handle()), NORMAL_PRIORITY_CLASS) };
    }
    #[cfg(not(windows))]
    let _ = pid;
}
