fn main() {
    // This fixture needs very little guest stack. A normal 1 MiB initial memory
    // per VM would exhaust the host memory budget before testing 100 frames.
    // Restrict only this guest's layout; never change the host budget or limit.
    println!("cargo:rustc-link-arg=-z");
    println!("cargo:rustc-link-arg=stack-size=16384");
}
