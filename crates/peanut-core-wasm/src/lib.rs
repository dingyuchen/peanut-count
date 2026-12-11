#[cfg(any(test, target_arch = "wasm32"))]
mod dispatch;

#[cfg(target_arch = "wasm32")]
mod abi;
