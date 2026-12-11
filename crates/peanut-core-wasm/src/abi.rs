use std::{ptr, slice};

use crate::dispatch;

#[unsafe(no_mangle)]
pub extern "C" fn pc_alloc(len: u32) -> *mut u8 {
    Box::into_raw(vec![0_u8; len as usize].into_boxed_slice()).cast()
}

/// # Safety
/// The pointer and length must be a live allocation from pc_alloc or pc_call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pc_free(ptr: *mut u8, len: u32) {
    let bytes = ptr::slice_from_raw_parts_mut(ptr, len as usize);
    unsafe { drop(Box::from_raw(bytes)) }
}

/// # Safety
/// Each nonempty input must reference a live allocation of at least its given length.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn pc_call(
    name_ptr: *const u8,
    name_len: u32,
    input_ptr: *const u8,
    input_len: u32,
) -> u64 {
    let name = if name_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(name_ptr, name_len as usize) }
    };
    let input = if input_len == 0 {
        &[]
    } else {
        unsafe { slice::from_raw_parts(input_ptr, input_len as usize) }
    };
    let output = dispatch::call(name, input).into_boxed_slice();
    let len = output.len() as u64;
    let ptr = Box::into_raw(output).cast::<u8>() as u64;
    (ptr << 32) | len
}
