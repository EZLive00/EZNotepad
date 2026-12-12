fn main() {
    // tauri_build::build() 只把 tauri.conf.json / capabilities 声明成
    // rerun-if-changed；但它生成的 Windows resource.rc 里是
    //   32512 ICON "<绝对路径>/icons/icon.ico"
    // 由 rc.exe 编进 resource.lib。也就是说，换图标文件本身并不会让
    // build script 重跑，增量构建出来的 exe 会一直带着第一次那个图标
    // （任务栏 / Alt+Tab / 资源管理器全是旧的），只有 clean build 才对。
    // 把整个 icons/ 补进依赖，换图标就必须重新编译资源。
    println!("cargo:rerun-if-changed=icons");

    // 前端（frontendDist = ../src）是**编译期内嵌**的：tauri-build 在
    // build script 里把所有文件写进 OUT_DIR 的生成代码，清单在那一刻定死。
    // 它自己只为「已知文件」声明 rerun-if-changed —— **新增**一个 .js 不会
    // 触发重跑，于是 cargo 报 Finished、exe 里却没有那个文件，前端 import
    // 直接 404，整条模块图崩掉、`window.__snp` 挂不上，表现为启动白屏。
    // 踩过一次：新增 bracket.js 后连跑三次探针都是「主窗口没有在预期时间内
    // 就绪（前端脚本没跑起来？）」，而 grep 二进制能直接证伪（源码里有
    // 「朴素计数」，exe 里是 0）。
    // 递归声明每个目录：**新建 / 删除文件会改父目录的 mtime**，所以目录本身
    // 进依赖就够覆盖增删；已有文件的内容改动由 tauri-build 自己的清单管。
    watch_dir(std::path::Path::new("../src"));

    tauri_build::build()
}

fn watch_dir(dir: &std::path::Path) {
    println!("cargo:rerun-if-changed={}", dir.display());
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for ent in rd.flatten() {
        let p = ent.path();
        if p.is_dir() { watch_dir(&p); }
    }
}
