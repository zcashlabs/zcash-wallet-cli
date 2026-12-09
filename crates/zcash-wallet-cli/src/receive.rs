use anyhow::Result;
use qrcode::{render::unicode::Dense1x2, QrCode};
use std::io::{IsTerminal, StdoutLock, Write};

pub(super) fn print_request(output: &mut StdoutLock<'_>, uri: &str) -> Result<()> {
    if output.is_terminal() {
        let qr = QrCode::new(uri)?.render::<Dense1x2>().build();
        // Set both colors, including the quiet zone, on dark and light terminals.
        for row in qr.lines() {
            writeln!(output, "\x1b[30;107m{row}\x1b[0m")?;
        }
    }
    writeln!(output, "{uri}")?;
    Ok(())
}
