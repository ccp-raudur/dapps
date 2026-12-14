/// Grid Ops flows, kept per Creation in one shared FlowBook.
///
/// A builder package cannot add a component to a Creation (installing one
/// needs the admin requirement), so the flows live here, keyed by the
/// Creation's object id. Only whoever holds the Creation's current AccessCap
/// can write them; anyone can read them.
module grid_flows::flows;

use core::access_cap::AccessCap;
use core::entity::Entity;
use sui::clock::Clock;
use sui::event;
use sui::table::{Self, Table};

/// Flows are a JSON document written by the dApp; this caps its size.
const MAX_BYTES: u64 = 32_000;

#[error(code = 0)]
const ENotOwner: vector<u8> = b"The cap is not the Creation's current AccessCap";
#[error(code = 1)]
const ETooBig: vector<u8> = b"Flows are larger than 32 000 bytes";

public struct FlowBook has key {
    id: UID,
    flows: Table<ID, Flows>,
}

public struct Flows has drop, store {
    data: vector<u8>,
    saved_by: address,
    saved_ms: u64,
    revision: u64,
}

public struct FlowsSaved has copy, drop {
    creation: ID,
    revision: u64,
    bytes: u64,
}

public struct FlowsCleared has copy, drop {
    creation: ID,
}

fun init(ctx: &mut TxContext) {
    transfer::share_object(FlowBook { id: object::new(ctx), flows: table::new(ctx) });
}

fun assert_owner(creation: &Entity, cap: &AccessCap) {
    assert!(creation.access_cap_id() == option::some(object::id(cap)), ENotOwner);
}

/// Save (or replace) the Creation's flows. `cap` must be its current AccessCap.
public fun save(
    book: &mut FlowBook,
    creation: &Entity,
    cap: &AccessCap,
    data: vector<u8>,
    clock: &Clock,
    ctx: &TxContext,
) {
    assert_owner(creation, cap);
    assert!(data.length() <= MAX_BYTES, ETooBig);
    let key = creation.id();
    let revision = if (book.flows.contains(key)) {
        let old = book.flows.remove(key);
        old.revision + 1
    } else 1;
    let bytes = data.length();
    book.flows.add(key, Flows { data, saved_by: ctx.sender(), saved_ms: clock.timestamp_ms(), revision });
    event::emit(FlowsSaved { creation: key, revision, bytes });
}

/// Remove the Creation's flows. `cap` must be its current AccessCap.
public fun clear(book: &mut FlowBook, creation: &Entity, cap: &AccessCap) {
    assert_owner(creation, cap);
    let key = creation.id();
    if (book.flows.contains(key)) {
        book.flows.remove(key);
        event::emit(FlowsCleared { creation: key });
    }
}

/// The Creation's flows, or empty when none are saved. Call it simulated.
public fun get(book: &FlowBook, creation: ID): (vector<u8>, u64, u64) {
    if (!book.flows.contains(creation)) return (vector[], 0, 0);
    let f = book.flows.borrow(creation);
    (f.data, f.revision, f.saved_ms)
}

#[test_only]
public fun init_for_testing(ctx: &mut TxContext) {
    init(ctx)
}
