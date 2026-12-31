//! 4-slot LRU WebView budget manager (`SandboxSlotManager`) with pin protection.
//!
//! Mirrors `HtmlSandboxPreview.tsx`'s `MAX_ACTIVE_SANDBOX_IFRAMES = 4` slot manager:
//! - 0 active instances at startup
//! - Claims move a slot to the most-recently-used tail
//! - When active count exceeds `MAX_ACTIVE_SANDBOX_SLOTS`, evicts the oldest non-pinned slot(s)
//! - Pinned slots (e.g. fullscreen preview) are never evicted by LRU pressure

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex, OnceLock};

pub const MAX_ACTIVE_SANDBOX_SLOTS: usize = 4;

#[derive(Debug, Clone)]
pub struct SandboxSlotManager {
    max_slots: usize,
    active_order: Vec<String>,
    pinned: HashSet<String>,
    total_mounts: u64,
    total_destroys: u64,
    total_evictions: u64,
}

impl Default for SandboxSlotManager {
    fn default() -> Self {
        Self::new()
    }
}

impl SandboxSlotManager {
    pub fn new() -> Self {
        Self::with_capacity(MAX_ACTIVE_SANDBOX_SLOTS)
    }

    pub fn with_capacity(max_slots: usize) -> Self {
        Self {
            max_slots: max_slots.max(1),
            active_order: Vec::new(),
            pinned: HashSet::new(),
            total_mounts: 0,
            total_destroys: 0,
            total_evictions: 0,
        }
    }

    pub fn max_slots(&self) -> usize {
        self.max_slots
    }

    pub fn active_count(&self) -> usize {
        self.active_order.len()
    }

    pub fn active_slots(&self) -> &[String] {
        &self.active_order
    }

    pub fn is_active(&self, slot_id: &str) -> bool {
        self.active_order.iter().any(|id| id == slot_id)
    }

    pub fn is_pinned(&self, slot_id: &str) -> bool {
        self.pinned.contains(slot_id)
    }

    pub fn total_mounts(&self) -> u64 {
        self.total_mounts
    }

    pub fn total_destroys(&self) -> u64 {
        self.total_destroys
    }

    pub fn total_evictions(&self) -> u64 {
        self.total_evictions
    }

    /// Claims (or refreshes to MRU) a slot, returning any evicted non-pinned slot IDs in LRU order.
    pub fn claim(&mut self, slot_id: impl Into<String>, pinned: bool) -> Vec<String> {
        let slot_id = slot_id.into();
        if pinned {
            self.pinned.insert(slot_id.clone());
        }

        let was_active = if let Some(idx) = self.active_order.iter().position(|id| id == &slot_id) {
            self.active_order.remove(idx);
            true
        } else {
            false
        };

        self.active_order.push(slot_id);
        if !was_active {
            self.total_mounts += 1;
        }

        self.evict_overflow()
    }

    /// Updates pin status for an existing slot and evicts non-pinned overflow if unpinned.
    pub fn set_pinned(&mut self, slot_id: &str, pinned: bool) -> Vec<String> {
        if pinned {
            if self.is_active(slot_id) {
                self.pinned.insert(slot_id.to_string());
            }
            Vec::new()
        } else {
            self.pinned.remove(slot_id);
            self.evict_overflow()
        }
    }

    /// Releases a slot (unmounts and unpins it). Returns `true` if it was active.
    pub fn release(&mut self, slot_id: &str) -> bool {
        self.pinned.remove(slot_id);
        if let Some(idx) = self.active_order.iter().position(|id| id == slot_id) {
            self.active_order.remove(idx);
            self.total_destroys += 1;
            true
        } else {
            false
        }
    }

    /// Releases all active slots and returns their IDs.
    pub fn clear(&mut self) -> Vec<String> {
        let removed = std::mem::take(&mut self.active_order);
        self.pinned.clear();
        self.total_destroys += removed.len() as u64;
        removed
    }

    fn evict_overflow(&mut self) -> Vec<String> {
        let mut evicted = Vec::new();
        while self.active_order.len() > self.max_slots {
            let Some(evict_idx) = self
                .active_order
                .iter()
                .position(|id| !self.pinned.contains(id))
            else {
                break;
            };
            let removed_id = self.active_order.remove(evict_idx);
            self.total_evictions += 1;
            self.total_destroys += 1;
            evicted.push(removed_id);
        }
        evicted
    }
}

pub type EvictionCallback = Arc<dyn Fn() + Send + Sync>;

/// Thread-safe shared slot coordinator with eviction callbacks so multiple live
/// `SandboxPreviewView` instances respect the global 4-slot WebView budget.
#[derive(Clone)]
pub struct SharedSandboxSlots {
    inner: Arc<Mutex<SharedSandboxSlotsInner>>,
}

struct SharedSandboxSlotsInner {
    manager: SandboxSlotManager,
    eviction_hooks: HashMap<String, EvictionCallback>,
}

impl Default for SharedSandboxSlots {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedSandboxSlots {
    pub fn new() -> Self {
        Self::with_capacity(MAX_ACTIVE_SANDBOX_SLOTS)
    }

    pub fn with_capacity(max_slots: usize) -> Self {
        Self {
            inner: Arc::new(Mutex::new(SharedSandboxSlotsInner {
                manager: SandboxSlotManager::with_capacity(max_slots),
                eviction_hooks: HashMap::new(),
            })),
        }
    }

    /// Process-wide default shared slot coordinator (0 active slots at startup).
    pub fn global() -> &'static Self {
        static GLOBAL: OnceLock<SharedSandboxSlots> = OnceLock::new();
        GLOBAL.get_or_init(SharedSandboxSlots::new)
    }

    pub fn claim(
        &self,
        slot_id: impl Into<String>,
        pinned: bool,
        on_evict: Option<EvictionCallback>,
    ) -> Vec<String> {
        let slot_id = slot_id.into();
        let (evicted, hooks): (Vec<String>, Vec<EvictionCallback>) = {
            let mut guard = self.inner.lock().expect("sandbox slots lock poisoned");
            if let Some(cb) = on_evict {
                guard.eviction_hooks.insert(slot_id.clone(), cb);
            }
            let evicted = guard.manager.claim(slot_id, pinned);
            let hooks = evicted
                .iter()
                .filter_map(|id| guard.eviction_hooks.remove(id))
                .collect();
            (evicted, hooks)
        };

        for cb in hooks {
            cb();
        }
        evicted
    }

    pub fn set_pinned(&self, slot_id: &str, pinned: bool) -> Vec<String> {
        let (evicted, hooks): (Vec<String>, Vec<EvictionCallback>) = {
            let mut guard = self.inner.lock().expect("sandbox slots lock poisoned");
            let evicted = guard.manager.set_pinned(slot_id, pinned);
            let hooks = evicted
                .iter()
                .filter_map(|id| guard.eviction_hooks.remove(id))
                .collect();
            (evicted, hooks)
        };

        for cb in hooks {
            cb();
        }
        evicted
    }

    pub fn release(&self, slot_id: &str) -> bool {
        let mut guard = self.inner.lock().expect("sandbox slots lock poisoned");
        guard.eviction_hooks.remove(slot_id);
        guard.manager.release(slot_id)
    }

    pub fn is_active(&self, slot_id: &str) -> bool {
        self.inner
            .lock()
            .expect("sandbox slots lock poisoned")
            .manager
            .is_active(slot_id)
    }

    pub fn active_count(&self) -> usize {
        self.inner
            .lock()
            .expect("sandbox slots lock poisoned")
            .manager
            .active_count()
    }
}
