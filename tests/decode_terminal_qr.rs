//! Independent decoder for terminal output captured by the two-wallet Regtest.
use anyhow::{ensure, Context, Result};
use std::io::{self, Read};

fn main() -> Result<()> {
    let mut screen = String::new();
    io::stdin().read_to_string(&mut screen)?;
    let mut pixels = Vec::new();
    let mut width = None;
    for line in screen.lines() {
        let Some(cells) = line
            .strip_prefix("\x1b[30;107m")
            .and_then(|s| s.strip_suffix("\x1b[0m"))
        else {
            continue;
        };
        for top in [true, false] {
            let mut row = Vec::new();
            for cell in cells.chars() {
                ensure!(
                    matches!(cell, ' ' | '▀' | '▄' | '█'),
                    "Unexpected QR character"
                );
                let dark = cell == '█' || cell == if top { '▀' } else { '▄' };
                row.extend([if dark { 0 } else { 255 }; 4]);
            }
            ensure!(
                !row.is_empty() && *width.get_or_insert(row.len()) == row.len(),
                "Inconsistent QR row width"
            );
            for _ in 0..4 {
                pixels.extend_from_slice(&row);
            }
        }
    }
    let width = width.context("No QR rows in terminal output")?;
    let mut decoder = quircs::Quirc::default();
    let code = decoder
        .identify(width, pixels.len() / width, &pixels)
        .next()
        .context("QR code not detected")??;
    println!("{}", String::from_utf8(code.decode()?.payload)?);
    Ok(())
}
