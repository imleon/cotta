//! Cotta's palette (from the former Electron app's stylesheet) as a rune-kit `Kit`. Cotta has no dark theme
//! yet; the dark seed is a warm counterpart of the light one.
use rune::Color;
use rune::color::hex;
use rune_kit::{Kit, PaletteSeed};

fn c(s: &str) -> Color {
    hex(s).expect("palette colour")
}

pub fn kit(dark: bool) -> Kit {
    let seed = if dark {
        PaletteSeed {
            bg: c("#1d1c1a"),
            fg: c("#ecebe7"),
            accent: c("#d97757"),
        }
    } else {
        // --surface-canvas, --text-primary, --interactive-default
        PaletteSeed {
            bg: c("#f4f3f0"),
            fg: c("#141413"),
            accent: c("#d97757"),
        }
    };
    Kit::from_palette(seed)
}

/// Colours the kit doesn't name.
pub struct Extra {
    pub success: Color,
    pub failed: Color,
    pub running: Color,
    pub user_bubble: Color,
}

pub fn extra(dark: bool) -> Extra {
    if dark {
        Extra {
            success: c("#54a875"),
            failed: c("#d9685b"),
            running: c("#d97757"),
            user_bubble: c("#2b2a27"),
        }
    } else {
        // --status-completed, --status-failed, --interactive-default, --surface-selected
        Extra {
            success: c("#54a875"),
            failed: c("#d9685b"),
            running: c("#d97757"),
            user_bubble: c("#e8e7e3"),
        }
    }
}
