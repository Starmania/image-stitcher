// Native timing of the same kernels: cargo run --release --example bench -- <dir with g1.rgba g2.rgba>
use std::time::Instant;
fn main() {
    let dir = std::env::args().nth(1).unwrap();
    let load = |n: u32| std::fs::read(format!("{dir}/g{n}.rgba")).unwrap();
    unsafe {
        let (a, b) = (load(1), load(2));
        let t = Instant::now();
        let ha = seam_align::prepare(a.as_ptr(), 1220, 2712);
        let hb = seam_align::prepare(b.as_ptr(), 1220, 2712);
        println!("prepare x2 {:?}", t.elapsed());
        let mut out = [0f64; 16];
        if std::env::var("ONLY_PREPARE").is_ok() {
            return;
        }
        let t = Instant::now();
        seam_align::align_global(ha, hb, 2, out.as_mut_ptr());
        println!(
            "align_global {:?} dy={} found={}",
            t.elapsed(),
            out[2],
            out[0]
        );
    }
}
