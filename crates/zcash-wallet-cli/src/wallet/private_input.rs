//! Display a secret prompt only after the terminal has disabled input echo.
use anyhow::{Context, Result};
use rustix::termios::{
    tcgetattr, tcsetattr, LocalModes, OptionalActions, SpecialCodeIndex, Termios,
};
use std::{
    fs::{File, OpenOptions},
    io::{self, Read, Write},
};
use zeroize::Zeroizing;

struct PrivateInput {
    tty: File,
    original: Termios,
}

impl Read for PrivateInput {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let count = self.tty.read(buf)?;
        // Return through Drop before Ctrl+C can terminate the process.
        if buf[..count].contains(&3) {
            return Err(io::Error::new(
                io::ErrorKind::Interrupted,
                "Wallet input cancelled",
            ));
        }
        Ok(count)
    }
}

impl Drop for PrivateInput {
    fn drop(&mut self) {
        let _ = tcsetattr(&self.tty, OptionalActions::Now, &self.original);
    }
}

pub(super) fn hidden(prompt: &str) -> Result<Zeroizing<String>> {
    let mut tty = OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .context("Open a private interactive terminal for wallet input")?;
    let original = tcgetattr(&tty)?;
    let mut quiet = original.clone();
    quiet
        .local_modes
        .remove(LocalModes::ECHO | LocalModes::ECHONL | LocalModes::ICANON | LocalModes::ISIG);
    quiet.special_codes[SpecialCodeIndex::VMIN] = 1;
    quiet.special_codes[SpecialCodeIndex::VTIME] = 0;
    let input = PrivateInput {
        tty: tty.try_clone()?,
        original,
    };
    tcsetattr(&tty, OptionalActions::Now, &quiet)?;
    write!(tty, "{prompt}")?;
    tty.flush()?;
    let config = rpassword::ConfigBuilder::new()
        .input_reader(input)
        .output_discard()
        .build();
    let value = rpassword::read_password_with_config(config).map(Zeroizing::new);
    writeln!(tty)?;
    Ok(value?)
}
