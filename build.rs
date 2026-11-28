fn main() {
    #[cfg(target_os = "windows")]
    {
        let _ = embed_resource::compile("assets/stxt.rc", embed_resource::NONE);
    }
}
