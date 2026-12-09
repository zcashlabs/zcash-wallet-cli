//! Per-command SSH forwarding to the wallet server on remote loopback.
use anyhow::{ensure, Context, Result};
use std::{
    io::{IsTerminal, Read},
    net::{Ipv6Addr, TcpListener},
    process::{Child, Command, Stdio},
};

pub(super) struct Destination<'a> {
    login: &'a str,
    port: u16,
}

impl<'a> Destination<'a> {
    pub(super) fn parse(endpoint: &'a str) -> Result<Option<Self>> {
        let Some(route) = endpoint.strip_prefix("ssh://") else {
            return Ok(None);
        };
        let (login, port) = route
            .rsplit_once('/')
            .context("Expected an SSH login and wallet port")?;
        let (user, host) = login
            .split_once('@')
            .map_or((None, login), |(user, host)| (Some(user), host));
        fn name(s: &str) -> bool {
            s.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_')
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-._".contains(&c))
        }
        let ipv6 = host
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .is_some_and(|s| s.parse::<Ipv6Addr>().is_ok());
        ensure!(
            user.is_none_or(name) && (name(host) || ipv6),
            "Enter an SSH login such as alice@my-server or an SSH config alias"
        );
        let port: u16 = port
            .parse()
            .context("Enter a wallet port from 1 to 65535")?;
        ensure!(port != 0, "Enter a wallet port from 1 to 65535");
        Ok(Some(Self { login, port }))
    }
}

#[derive(Debug)]
pub(super) struct Tunnel {
    pub(super) route: String,
    pub(super) endpoint: String,
    child: Child,
}

impl Tunnel {
    pub(super) fn running(&mut self) -> Result<bool> {
        Ok(self.child.try_wait()?.is_none())
    }

    pub(super) fn open(route: &str, destination: Destination<'_>) -> Result<Self> {
        let local_port = TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port();
        let forward = format!("127.0.0.1:{local_port}:127.0.0.1:{}", destination.port);
        let mut command = Command::new("ssh");
        command.args([
            "-T",
            "-a",
            "-x",
            "-o",
            "ControlPath=none",
            "-o",
            "GatewayPorts=no",
            "-o",
            "ForkAfterAuthentication=no",
            "-o",
            "StdinNull=no",
            "-o",
            "ExitOnForwardFailure=yes",
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=2",
        ]);
        if !std::io::stdin().is_terminal() {
            command.args(["-o", "BatchMode=yes"]);
        }
        // The fixed remote command signals authenticated forwarding; EOF on the
        // parent's private pipe ends the session even if the wallet is killed.
        let child = command
            .args([
                "-L",
                &forward,
                "--",
                destination.login,
                "printf 'wallet-forward-ready\\n' && exec cat >/dev/null",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .context("Start the OpenSSH client (ssh)")?;
        let mut tunnel = Self {
            route: route.to_owned(),
            endpoint: format!("http://127.0.0.1:{local_port}"),
            child,
        };
        let mut ready = [0; b"wallet-forward-ready\n".len()];
        tunnel
            .child
            .stdout
            .take()
            .context("Open SSH readiness pipe")?
            .read_exact(&mut ready)
            .context(
                "SSH could not open the wallet tunnel. Check your server login and SSH host key",
            )?;
        ensure!(
            &ready == b"wallet-forward-ready\n",
            "Unexpected reply from the SSH login shell"
        );
        Ok(tunnel)
    }
}

impl Drop for Tunnel {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[cfg(test)]
mod tests {
    use super::Destination;

    #[test]
    fn accepts_ssh_logins_and_rejects_options_credentials_and_shell_syntax() {
        for login in ["node", "alice@node.example", "ops@[::1]"] {
            assert!(Destination::parse(&format!("ssh://{login}/9067")).is_ok());
        }
        for bad in [
            "-v",
            "joe@-oProxyCommand",
            "a:b@host",
            "a@b@c",
            "x $(id)",
            "x%h",
            "x\nline",
        ] {
            assert!(Destination::parse(&format!("ssh://{bad}/9067")).is_err());
        }
        for port in ["0", "65536", "port"] {
            assert!(Destination::parse(&format!("ssh://host/{port}")).is_err());
        }
    }
}
