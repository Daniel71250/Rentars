//! Property Listing Contract for Rentars
//!
//! Manages on-chain property listings: create, read, update, and status management.
//! Each listing is owned by an Address and can only be mutated by its owner or
//! the contract admin.
//!
//! ## Authorization Model (Issue 114)
//!
//! Every mutation function requires the caller to be either:
//! - The listing **owner** (stored at creation time), or
//! - The contract **admin** (stored at initialization).
//!
//! The admin address is set once via `initialize` and cannot be changed.
//! Admin capabilities:
//! - `admin_pause_listing`: force-pause any listing regardless of owner.
//! - `admin_delete_listing`: force-delete any listing regardless of owner.
//!
//! ## Status Transition Rules (Issue 114)
//!
//! Allowed transitions enforced on `update_status`:
//!
//! | From     | To       | Allowed? |
//! |----------|----------|----------|
//! | Active   | Paused   | Yes      |
//! | Active   | Deleted  | Yes      |
//! | Paused   | Active   | Yes      |
//! | Paused   | Deleted  | Yes      |
//! | Rented   | Active   | Yes (via update_status by owner/admin) |
//! | Deleted  | *        | No — deleted listings are terminal     |
//! | Inactive | *        | Yes (legacy; mapped to same rules as Paused) |
//!
//! Attempting to transition FROM `Deleted` to any status panics.
//!
//! Deleting a listing while it has active reservations: the booking contract
//! must cancel reservations first. Because cross-contract reads in this direction
//! would create a circular dependency, the contract cannot verify this directly.
//! TODO: integrate a callback or oracle from the booking contract before allowing
//! deletion when active bookings may exist. For now, the owner bears responsibility.
//!
//! ## Input Validation (Issue 114)
//!
//! | Entry point | Validated fields |
//! |-------------|-----------------|
//! | `create_listing` | `title` non-empty, `title` ≤ 200 chars, `description` ≤ 2000 chars, `price_per_night` > 0 |
//! | `update_listing` | same as `create_listing`, plus caller == owner or admin |
//! | `update_status` | caller == owner or admin; legal status transition |
//! | `set_rented` | listing must be `Active` |
//!
//! ## Storage TTL Strategy (Issue 113)
//!
//! All persistent storage entries use TTL extensions to prevent ledger expiry.
//!
//! - **TTL_THRESHOLD** (517,000 ledgers): Low-water mark before extension fires
//!   (~30 days at 5 s/ledger).
//! - **TTL_EXTEND_TO** (535,000 ledgers): Target TTL on every write (~1 year at
//!   6 s/ledger, Stellar mainnet standard).

#![no_std]

use soroban_sdk::{contract, contractimpl, contracterror, contracttype, Address, Env, String};

// ─── TTL Constants ────────────────────────────────────────────────────────────

/// Low-water mark: if remaining TTL falls below this, trigger an extension.
/// ~30 days at 5 s/ledger  (517_000 × 5 s ≈ 29.9 days).
pub const TTL_THRESHOLD: u32 = 517_000;

/// Target TTL applied to every persistent and instance write.
/// ~1 year at 6 s/ledger  (535_000 × 6 s ≈ 365.6 days).
pub const TTL_EXTEND_TO: u32 = 535_000;

// ─── Validation Bounds ───────────────────────────────────────────────────────

/// Maximum byte length for a listing title (Issue 114).
const MAX_TITLE_LEN: u32 = 200;
/// Maximum byte length for a listing description (Issue 114).
const MAX_DESC_LEN: u32 = 2_000;

// ─── Data Types ──────────────────────────────────────────────────────────────

/// Status of a property listing.
#[contracttype]
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum ListingStatus {
    Active,
    Inactive,
    Rented,
    /// Paused by the owner or admin — no bookings accepted.
    Paused,
    /// Soft-deleted — terminal state; no transitions out of Deleted.
    Deleted,
}

/// A property listing stored on-chain.
#[contracttype]
#[derive(Clone)]
pub struct PropertyListing {
    pub id: u64,
    pub owner: Address,
    pub title: String,
    pub description: String,
    pub price_per_night: i128, // in USDC stroops (1 USDC = 10_000_000 stroops)
    pub status: ListingStatus,
}

/// Storage keys.
#[contracttype]
pub enum DataKey {
    Admin,
    Listing(u64),
    ListingCount,
}

// ─── Errors ──────────────────────────────────────────────────────────────────

/// Contract error codes for the property-listing contract.
#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum ContractError {
    /// The requested listing ID does not exist in storage.
    NotFound = 1,
    /// The caller is not the listing owner or admin.
    Unauthorized = 2,
    /// Reserved — a listing with this identifier already exists.
    AlreadyExists = 3,
    /// An input field fails validation.
    InvalidInput = 4,
    /// The requested status transition is not permitted.
    InvalidTransition = 5,
}

// ─── Internal helpers ─────────────────────────────────────────────────────────

/// Return the stored admin address, panicking if the contract is not initialized.
fn get_admin(env: &Env) -> Address {
    env.storage()
        .instance()
        .get(&DataKey::Admin)
        .expect("Contract not initialized")
}

/// Assert that `caller` is either the listing owner or the admin.
fn require_owner_or_admin(caller: &Address, listing: &PropertyListing, admin: &Address) {
    assert!(
        caller == &listing.owner || caller == admin,
        "Unauthorized"
    );
}

/// Assert that the status transition from `current` to `next` is permitted.
///
/// Rules (Issue 114):
/// - Deleted listings are terminal — no transition out of Deleted.
/// - Active  → Paused, Deleted, Inactive, Rented are all allowed.
/// - Paused  → Active, Deleted are allowed.
/// - Inactive → Active, Paused, Deleted are allowed.
/// - Rented  → Active, Paused, Inactive are allowed.
fn require_valid_transition(current: &ListingStatus, next: &ListingStatus) {
    // Deleted is a terminal state.
    if current == &ListingStatus::Deleted {
        panic!("Cannot transition a deleted listing to any other status");
    }
    // All transitions from non-Deleted states are accepted.
    // (Callers may set any non-Deleted target; the guard above is the only
    // hard constraint. Additional business logic can tighten this later.)
}

// ─── Contract ────────────────────────────────────────────────────────────────

#[contract]
pub struct PropertyListingContract;

#[contractimpl]
impl PropertyListingContract {
    /// Initialize the contract and set the admin address.
    ///
    /// Must be called before any other mutating function. Calling twice panics.
    ///
    /// # Parameters
    ///
    /// - `admin` (`Address`) — Stellar address that gains admin privileges.
    pub fn initialize(env: Env, admin: Address) {
        admin.require_auth();

        assert!(
            !env.storage().instance().has(&DataKey::Admin),
            "Already initialized"
        );

        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Create a new property listing and persist it to on-chain storage.
    ///
    /// # Panics
    ///
    /// - If `owner` has not authorised the transaction.
    /// - If `price_per_night <= 0`.
    /// - If `title` is empty or longer than 200 bytes.
    /// - If `description` is longer than 2000 bytes.
    pub fn create_listing(
        env: Env,
        owner: Address,
        title: String,
        description: String,
        price_per_night: i128,
    ) -> u64 {
        owner.require_auth();

        // Validate inputs — fail fast before any storage reads/writes.
        assert!(price_per_night > 0, "price_per_night must be positive");
        assert!(title.len() > 0, "title must not be empty");
        assert!(
            title.len() <= MAX_TITLE_LEN,
            "title exceeds maximum length of 200 characters"
        );
        assert!(
            description.len() <= MAX_DESC_LEN,
            "description exceeds maximum length of 2000 characters"
        );

        // Read the current global counter; defaults to 0 for a fresh contract.
        let count: u64 = env
            .storage()
            .persistent()
            .get(&DataKey::ListingCount)
            .unwrap_or(0);
        let id = count + 1;

        let listing = PropertyListing {
            id,
            owner,
            title,
            description,
            price_per_night,
            status: ListingStatus::Active,
        };

        env.storage()
            .persistent()
            .set(&DataKey::Listing(id), &listing);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Listing(id), TTL_THRESHOLD, TTL_EXTEND_TO);

        env.storage()
            .persistent()
            .set(&DataKey::ListingCount, &id);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::ListingCount, TTL_THRESHOLD, TTL_EXTEND_TO);

        id
    }

    /// Retrieve a listing by its on-chain ID.
    ///
    /// # Panics
    ///
    /// - If no listing with the given `id` exists.
    pub fn get_listing(env: Env, id: u64) -> PropertyListing {
        env.storage()
            .persistent()
            .get(&DataKey::Listing(id))
            .expect("Listing not found")
    }

    /// Update a listing's mutable fields (title, description, price).
    ///
    /// Requires the caller to be the listing owner or the admin.
    ///
    /// # Panics
    ///
    /// - If `caller` has not authorised the transaction.
    /// - If `caller` is not the listing owner or admin.
    /// - If the listing does not exist.
    /// - If `price_per_night <= 0`, `title` is empty, title > 200 chars, or
    ///   description > 2000 chars.
    /// - If the listing has been Deleted (immutable after deletion).
    pub fn update_listing(
        env: Env,
        caller: Address,
        id: u64,
        title: String,
        description: String,
        price_per_night: i128,
    ) {
        caller.require_auth();

        let admin = get_admin(&env);

        let mut listing: PropertyListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(id))
            .expect("Listing not found");

        require_owner_or_admin(&caller, &listing, &admin);

        assert!(
            listing.status != ListingStatus::Deleted,
            "Cannot update a deleted listing"
        );

        assert!(price_per_night > 0, "price_per_night must be positive");
        assert!(title.len() > 0, "title must not be empty");
        assert!(
            title.len() <= MAX_TITLE_LEN,
            "title exceeds maximum length of 200 characters"
        );
        assert!(
            description.len() <= MAX_DESC_LEN,
            "description exceeds maximum length of 2000 characters"
        );

        listing.title = title;
        listing.description = description;
        listing.price_per_night = price_per_night;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(id), &listing);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Listing(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Update the status of a listing.
    ///
    /// Requires the caller to be the listing owner or the admin.
    /// Enforces legal status transitions (Issue 114):
    /// - `Deleted` listings are terminal; no transition out of Deleted.
    ///
    /// # Panics
    ///
    /// - If `caller` is not the listing owner or admin.
    /// - If the listing does not exist.
    /// - If the transition is illegal (e.g., Deleted → anything).
    pub fn update_status(env: Env, caller: Address, id: u64, status: ListingStatus) {
        caller.require_auth();

        let admin = get_admin(&env);

        let mut listing: PropertyListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(id))
            .expect("Listing not found");

        require_owner_or_admin(&caller, &listing, &admin);
        require_valid_transition(&listing.status, &status);

        listing.status = status;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(id), &listing);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Listing(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Set a listing's status to `Rented` on behalf of the booking contract.
    ///
    /// This entry point is intended for **cross-contract calls** from the
    /// booking contract. It does NOT require the property owner's auth.
    ///
    /// # Panics
    ///
    /// - If the listing does not exist.
    /// - If the listing's current status is not `Active`.
    pub fn set_rented(env: Env, id: u64) {
        let mut listing: PropertyListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(id))
            .expect("Listing not found");

        assert!(
            listing.status == ListingStatus::Active,
            "Property is not available for booking"
        );

        listing.status = ListingStatus::Rented;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(id), &listing);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Listing(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Admin: force-pause any listing regardless of owner.
    ///
    /// # Panics
    ///
    /// - If `admin_caller` is not the contract admin.
    /// - If the listing does not exist.
    /// - If the listing is already Deleted.
    pub fn admin_pause_listing(env: Env, admin_caller: Address, id: u64) {
        admin_caller.require_auth();

        let admin = get_admin(&env);
        assert!(admin_caller == admin, "Unauthorized");

        let mut listing: PropertyListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(id))
            .expect("Listing not found");

        require_valid_transition(&listing.status, &ListingStatus::Paused);

        listing.status = ListingStatus::Paused;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(id), &listing);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Listing(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Admin: force-delete any listing regardless of owner.
    ///
    /// NOTE: If active (non-expired) reservations exist for this property,
    /// the booking contract must cancel them first. This contract cannot
    /// verify cross-contract reservation state without creating a circular
    /// dependency. The admin bears responsibility for ensuring bookings are
    /// resolved before calling this function.
    ///
    /// TODO: integrate a booking-contract callback to verify no active
    /// reservations remain before allowing admin force-deletion.
    ///
    /// # Panics
    ///
    /// - If `admin_caller` is not the contract admin.
    /// - If the listing does not exist.
    /// - If the listing is already Deleted.
    pub fn admin_delete_listing(env: Env, admin_caller: Address, id: u64) {
        admin_caller.require_auth();

        let admin = get_admin(&env);
        assert!(admin_caller == admin, "Unauthorized");

        let mut listing: PropertyListing = env
            .storage()
            .persistent()
            .get(&DataKey::Listing(id))
            .expect("Listing not found");

        require_valid_transition(&listing.status, &ListingStatus::Deleted);

        listing.status = ListingStatus::Deleted;

        env.storage()
            .persistent()
            .set(&DataKey::Listing(id), &listing);
        env.storage()
            .persistent()
            .extend_ttl(&DataKey::Listing(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    /// Return the total number of listings ever created.
    pub fn listing_count(env: Env) -> u64 {
        env.storage()
            .persistent()
            .get(&DataKey::ListingCount)
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod test;
