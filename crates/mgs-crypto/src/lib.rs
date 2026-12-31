//! Noise E2EE, scrypt, and mobile pairing/session authentication primitives for Mangosteen.
//!
//! This crate is intentionally independent of `mgs-protocol` and maintains 100% byte-for-byte
//! cryptographic and wire-format parity with Mangosteen's TypeScript core (`src/core/noise_e2ee.ts`,
//! `src/core/scrypt.ts`, `src/core/mobile_auth.ts`) and iOS Swift `MangosteenCrypto`.

pub mod error;
pub mod mobile_auth;
pub mod noise;
pub mod scrypt;

pub use error::{CryptoError, CryptoResult};
