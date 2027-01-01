//! Application shell, frameless titlebar, multi-device sidebar, OOB/WorkspaceHome,
//! modal overlays (`GlobalSearchDialog`, `AddDeviceDialog`, `EditDeviceDialog`,
//! `MobileExportDialog`), and auxiliary windows (`QuickBarWindow`, `TrayPopoverWindow`).

pub mod viewmodel;

#[cfg(feature = "gui")]
pub mod app;
#[cfg(feature = "gui")]
pub mod auxiliary;
#[cfg(feature = "gui")]
pub mod dialogs;
#[cfg(feature = "gui")]
pub mod sidebar;

pub use viewmodel::{
    AddDeviceFormState, AddDeviceTab, CenterStageRoute, ConnectionSummaryPill, EditDeviceFormState,
    FlatSidebarRow, GlobalQuickAction, GlobalSearchEntry, GlobalSearchState,
    MAX_PROVISION_LOG_LINES, MobileExportTab, MobilePairingState, OobFlowState, OobPhase,
    OutboundRelayFormState, PairedMobileDevice, PendingSasApproval, ProvisionLogBuffer,
    QuickBarDispatchPayload, QuickBarMode, QuickBarProjectOption, QuickBarViewModel,
    QuickDispatchRunMode, ShellLayoutCoordinator, ShellModalKind, ShellPanelDisposition,
    SidebarDeviceGroup, SidebarMode, SidebarProjectGroup, SidebarTaskRow, SidebarViewModel,
    StatusTone, TrayAttentionItem, TrayDeviceStatusRow, TrayPopoverViewModel,
    ValidatedAddDeviceAction, build_sidebar_model, build_tray_popover_model,
    compute_connection_pill, connection_status_meta, flatten_sidebar_rows, format_project_counters,
    is_insecure_plaintext_lan_url, parse_mobile_status_json, parse_valid_port,
    resolve_center_stage, resolve_narrow_panel_mode, task_status_meta, validate_add_device_form,
    validate_http_url,
};

#[cfg(feature = "gui")]
pub use app::{HotkeyRebindCallback, MangosteenDesktopApp};
#[cfg(feature = "gui")]
pub use auxiliary::{
    QuickBarWindow, TrayPopoverWindow, quickbar_window_options, tray_popover_window_options,
};
#[cfg(feature = "gui")]
pub use dialogs::{
    AddDeviceDialog, AddDeviceEvent, EditDeviceDialog, EditDeviceEvent, GlobalSearchDialog,
    GlobalSearchEvent, MobileExportDialog, MobileExportEvent,
};
#[cfg(feature = "gui")]
pub use sidebar::{SidebarEvent, SidebarView};
