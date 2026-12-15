//! Adarsh's Media Player (AM Player) - Native Tauri v2 Library Entry Point
//!
//! Exposes:
//! - `dsp`: High-Performance 32-bit Floating-Point Audio DSP & Real-Time Buffer Pipeline
//! - `metadata`: Ultra-Fast Zero-Copy Binary Media & Cover Art Parser (< 1ms)
//! - `vlc_bridge`: Hardware Acceleration & LibVLC Direct3D11/DXVA2/Vulkan Bridge

pub mod dsp;
pub mod metadata;
pub mod vlc_bridge;

use dsp::{EarSwapProcessor, SpatialTrajectory16D};
use serde::Serialize;
use std::sync::Mutex;
use tauri::{State, Window};

pub struct AppState {
    pub ear_swap: Mutex<EarSwapProcessor>,
    pub spatial_16d: Mutex<SpatialTrajectory16D>,
    pub vlc_controller: Mutex<vlc_bridge::VlcBridgeController>,
}

#[derive(Serialize)]
pub struct EngineTelemetry {
    pub status: String,
    pub version: String,
    pub engine: String,
    pub modules: Vec<String>,
    pub hardware_acceleration: String,
    pub memory_footprint: String,
    pub max_fps: u32,
    pub zero_copy_slices: bool,
    pub tauri_native: bool,
}

#[derive(Serialize)]
pub struct SpatialTrajectoryResult {
    pub x: f32,
    pub y: f32,
    pub z: f32,
    pub itd_left: f32,
    pub itd_right: f32,
    pub pinna_gain: f32,
    pub behind_cutoff: f32,
    pub stereo_bass_pan: f32,
    pub reverb_ratio: f32,
}

#[derive(Serialize)]
pub struct ExtractedMetadataResult {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub year: Option<String>,
    pub duration_seconds: f64,
    pub mime_type: String,
    pub has_picture: bool,
}

#[derive(Serialize)]
pub struct VlcStatusResult {
    pub backend: String,
    pub is_hardware_accelerated: bool,
    pub surface_width: u32,
    pub surface_height: u32,
    pub target_fps: f32,
    pub memory_footprint_mb: f32,
    pub dropped_frames: u64,
    pub decoded_frames: u64,
    pub audio_delay_ms: i64,
    pub subtitle_delay_ms: i64,
}

#[tauri::command]
pub fn am_get_engine_status() -> EngineTelemetry {
    EngineTelemetry {
        status: "online".into(),
        version: "2.2.4".into(),
        engine: "AM Player Rust Native Core (Tauri Desktop)".into(),
        modules: vec!["dsp".into(), "metadata".into(), "vlc_bridge".into()],
        hardware_acceleration: "Direct3D11 / DXVA2 / Vulkan Video Decode".into(),
        memory_footprint: "< 35MB RAM".into(),
        max_fps: 120,
        zero_copy_slices: true,
        tauri_native: true,
    }
}

#[tauri::command]
pub fn am_dsp_compute_16d_trajectory(
    state: State<AppState>,
    speed: Option<f32>,
    base_radius: Option<f32>,
) -> SpatialTrajectoryResult {
    let mut traj = state.spatial_16d.lock().unwrap_or_else(|e| e.into_inner());
    let speed_val = speed.unwrap_or(0.034);
    let radius_val = base_radius.unwrap_or(2.5);
    let pos = traj.next_position(speed_val, radius_val);

    SpatialTrajectoryResult {
        x: pos.x,
        y: pos.y,
        z: pos.z,
        itd_left: pos.itd_seconds_left,
        itd_right: pos.itd_seconds_right,
        pinna_gain: pos.pinna_gain_db,
        behind_cutoff: pos.behind_cutoff_hz,
        stereo_bass_pan: pos.stereo_bass_pan,
        reverb_ratio: pos.reverb_wet_level,
    }
}

#[tauri::command]
pub fn am_dsp_toggle_ear_swap(state: State<AppState>, enabled: bool) -> bool {
    let mut processor = state.ear_swap.lock().unwrap_or_else(|e| e.into_inner());
    processor.set_enabled(enabled);
    processor.enabled
}

#[tauri::command]
pub fn am_extract_metadata_bytes(data: Vec<u8>) -> Option<ExtractedMetadataResult> {
    metadata::extract_metadata(&data).map(|m| ExtractedMetadataResult {
        title: m.title,
        artist: m.artist,
        album: m.album,
        year: m.year,
        duration_seconds: m.duration_seconds,
        mime_type: m.mime_type.to_string(),
        has_picture: m.picture_data.is_some(),
    })
}

#[tauri::command]
pub fn am_vlc_get_hw_status(state: State<AppState>) -> VlcStatusResult {
    let controller = state.vlc_controller.lock().unwrap_or_else(|e| e.into_inner());
    let status = controller.get_status();

    let backend_str = match status.backend {
        vlc_bridge::HwAccelBackend::Direct3D11 => "Direct3D11",
        vlc_bridge::HwAccelBackend::Dxva2 => "DXVA2",
        vlc_bridge::HwAccelBackend::Vulkan => "Vulkan",
        vlc_bridge::HwAccelBackend::Vaapi => "VAAPI",
        vlc_bridge::HwAccelBackend::VideoToolbox => "VideoToolbox",
        vlc_bridge::HwAccelBackend::SoftwareFallback => "SoftwareFallback",
    };

    VlcStatusResult {
        backend: backend_str.into(),
        is_hardware_accelerated: status.is_hardware_accelerated,
        surface_width: status.surface_width,
        surface_height: status.surface_height,
        target_fps: status.target_fps,
        memory_footprint_mb: (status.estimated_memory_bytes as f32) / (1024.0 * 1024.0),
        dropped_frames: status.dropped_frames,
        decoded_frames: status.decoded_frames,
        audio_delay_ms: controller.get_audio_delay(),
        subtitle_delay_ms: controller.get_subtitle_delay(),
    }
}

#[tauri::command]
pub fn am_vlc_step_frame(current_time_s: f64, direction: i32, fps: f64) -> f64 {
    vlc_bridge::VlcBridgeController::step_frame_seconds(current_time_s, direction, fps)
}

#[tauri::command]
pub fn am_vlc_calculate_seek(target_time_s: f64, duration_s: f64) -> f64 {
    vlc_bridge::VlcBridgeController::calculate_keyframe_seek(target_time_s, duration_s)
}

#[tauri::command]
pub fn am_vlc_get_startup_args(state: State<AppState>) -> Vec<String> {
    let controller = state.vlc_controller.lock().unwrap_or_else(|e| e.into_inner());
    controller.get_vlc_argv().into_iter().map(String::from).collect()
}

#[tauri::command]
pub fn am_vlc_set_audio_delay(state: State<AppState>, delay_ms: i64) -> i64 {
    let controller = state.vlc_controller.lock().unwrap_or_else(|e| e.into_inner());
    controller.set_audio_delay(delay_ms)
}

#[tauri::command]
pub fn am_vlc_set_sub_delay(state: State<AppState>, delay_ms: i64) -> i64 {
    let controller = state.vlc_controller.lock().unwrap_or_else(|e| e.into_inner());
    controller.set_subtitle_delay(delay_ms)
}

#[tauri::command]
pub fn am_window_minimize(window: Window) {
    let _ = window.minimize();
}

#[tauri::command]
pub fn am_window_maximize(window: Window) {
    if let Ok(is_maximized) = window.is_maximized() {
        if is_maximized {
            let _ = window.unmaximize();
        } else {
            let _ = window.maximize();
        }
    }
}

#[tauri::command]
pub fn am_window_close(window: Window) {
    let _ = window.close();
}

#[tauri::command]
pub fn am_window_toggle_fullscreen(window: Window) {
    if let Ok(is_fs) = window.is_fullscreen() {
        let _ = window.set_fullscreen(!is_fs);
    }
}

#[derive(Serialize)]
pub struct NativeFileInfo {
    pub name: String,
    pub path: String,
    pub size: u64,
    pub is_audio: bool,
}

#[derive(Serialize)]
pub struct NativeFolderResult {
    pub folder_path: String,
    pub folder_name: String,
    pub files: Vec<NativeFileInfo>,
}

#[tauri::command]
pub fn am_delete_file(path: String) -> Result<bool, String> {
    if path.is_empty() {
        return Err("No path provided".into());
    }
    let p = std::path::Path::new(&path);
    if !p.exists() {
        return Ok(true);
    }
    let delays_ms = [0u64, 120, 250, 450, 700];
    let mut last_err = String::new();
    for delay in delays_ms {
        if delay > 0 {
            std::thread::sleep(std::time::Duration::from_millis(delay));
        }
        if !p.exists() {
            return Ok(true);
        }
        match std::fs::remove_file(p) {
            Ok(_) => return Ok(true),
            Err(e) => {
                if e.kind() == std::io::ErrorKind::NotFound {
                    return Ok(true);
                }
                last_err = e.to_string();
            }
        }
    }
    Err(last_err)
}

#[tauri::command]
pub fn am_write_file_bytes(path: String, bytes: Vec<u8>) -> Result<bool, String> {
    if path.is_empty() {
        return Err("No path provided".into());
    }
    let p = std::path::Path::new(&path);
    std::fs::write(p, bytes).map(|_| true).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn am_scan_folder(folder_path: String) -> Result<NativeFolderResult, String> {
    let p = std::path::Path::new(&folder_path);
    if !p.is_dir() {
        return Err("Directory does not exist".into());
    }
    let mut files = Vec::new();
    let audio_exts = ["mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "wma"];
    let video_exts = ["mp4", "mkv", "webm", "avi", "flv", "mov", "ts", "m2ts", "wmv", "m4v"];

    if let Ok(entries) = std::fs::read_dir(p) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(ext) = path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()) {
                    let is_audio = audio_exts.contains(&ext.as_str());
                    let is_video = video_exts.contains(&ext.as_str());
                    if is_audio || is_video {
                        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
                        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                        files.push(NativeFileInfo {
                            name,
                            path: path.to_string_lossy().to_string(),
                            size,
                            is_audio,
                        });
                    }
                }
            }
        }
    }

    let folder_name = p.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    Ok(NativeFolderResult {
        folder_path,
        folder_name,
        files,
    })
}

#[tauri::command]
pub fn am_open_native_file_dialog(filter_type: Option<String>) -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let filter = match filter_type.as_deref() {
            Some("audio") => "Audio Files (*.mp3;*.wav;*.flac;*.m4a;*.aac;*.ogg)|*.mp3;*.wav;*.flac;*.m4a;*.aac;*.ogg|All Files (*.*)|*.*",
            Some("video") => "Video Files (*.mp4;*.mkv;*.webm;*.avi;*.flv;*.mov;*.ts)|*.mp4;*.mkv;*.webm;*.avi;*.flv;*.mov;*.ts|All Files (*.*)|*.*",
            Some("sub") => "Subtitle Files (*.srt;*.vtt;*.ass;*.ssa)|*.srt;*.vtt;*.ass;*.ssa|All Files (*.*)|*.*",
            Some("pdf") => "PDF Documents (*.pdf)|*.pdf|All Files (*.*)|*.*",
            _ => "Media Files (*.mp4;*.mkv;*.webm;*.avi;*.flv;*.mov;*.ts;*.mp3;*.wav;*.flac)|*.mp4;*.mkv;*.webm;*.avi;*.flv;*.mov;*.ts;*.mp3;*.wav;*.flac|All Files (*.*)|*.*",
        };
        let script = format!(
            "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.OpenFileDialog; $f.Filter = '{}'; $f.Title = 'Select Media File'; if($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){{ Write-Output $f.FileName }}",
            filter
        );
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", &script])
            .output()
            .map_err(|e| e.to_string())?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if res.is_empty() {
            Ok(None)
        } else {
            Ok(Some(res))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = filter_type;
        Ok(None)
    }
}

#[tauri::command]
pub fn am_open_native_folder_dialog() -> Result<Option<String>, String> {
    #[cfg(target_os = "windows")]
    {
        let script = "Add-Type -AssemblyName System.Windows.Forms; $f = New-Object System.Windows.Forms.FolderBrowserDialog; $f.Description = 'Select Media Folder'; if($f.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK){ Write-Output $f.SelectedPath }";
        let output = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", script])
            .output()
            .map_err(|e| e.to_string())?;
        let res = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if res.is_empty() {
            Ok(None)
        } else {
            Ok(Some(res))
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        Ok(None)
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .manage(AppState {
            ear_swap: Mutex::new(EarSwapProcessor::new()),
            spatial_16d: Mutex::new(SpatialTrajectory16D::default()),
            vlc_controller: Mutex::new(vlc_bridge::VlcBridgeController::new()),
        })
        .invoke_handler(tauri::generate_handler![
            am_get_engine_status,
            am_dsp_compute_16d_trajectory,
            am_dsp_toggle_ear_swap,
            am_extract_metadata_bytes,
            am_vlc_get_hw_status,
            am_vlc_step_frame,
            am_vlc_calculate_seek,
            am_vlc_get_startup_args,
            am_vlc_set_audio_delay,
            am_vlc_set_sub_delay,
            am_window_minimize,
            am_window_maximize,
            am_window_close,
            am_window_toggle_fullscreen,
            am_delete_file,
            am_write_file_bytes,
            am_scan_folder,
            am_open_native_file_dialog,
            am_open_native_folder_dialog,
        ])
        .run(tauri::generate_context!())
        .expect("error while running AM Player Tauri application");
}
