//! Whether this Mac can route to a machine's address, judged from its own networks: for the message when a machine of
//! the account can't be reached (it listens on a network this Mac isn't on, say). A judgement only: an address in the
//! same range may still be another network of the same numbers.
use std::ffi::CStr;
use std::net::Ipv4Addr;

/// One of this Mac's IPv4 addresses, with its network.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LocalNetwork {
    pub interface: String,
    pub address: Ipv4Addr,
    pub mask: Ipv4Addr,
}

impl LocalNetwork {
    fn contains(&self, ip: Ipv4Addr) -> bool {
        let mask = u32::from(self.mask);
        u32::from(ip) & mask == u32::from(self.address) & mask
    }

    /// `en0 192.168.1.23/24`, `utun4 100.101.1.2 (Tailscale)`.
    pub fn describe(&self) -> String {
        let prefix = u32::from(self.mask).count_ones();
        let tailscale = if is_tailscale(self.address) { " (Tailscale)" } else { "" };
        if prefix == 32 {
            format!("{} {}{tailscale}", self.interface, self.address)
        } else {
            format!("{} {}/{prefix}{tailscale}", self.interface, self.address)
        }
    }
}

/// Tailscale's addresses (100.64.0.0/10, the shared address space it uses).
fn is_tailscale(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    a == 100 && (64..128).contains(&b)
}

/// This Mac's IPv4 addresses that are up, loopback left out.
pub fn local_networks() -> Vec<LocalNetwork> {
    let mut networks = Vec::new();
    let mut first: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills a list freed below with freeifaddrs; every pointer read is checked for null, and an
    // AF_INET address (and its netmask) is a sockaddr_in.
    unsafe {
        if libc::getifaddrs(&mut first) != 0 {
            return networks;
        }
        let mut cursor = first;
        while let Some(entry) = cursor.as_ref() {
            cursor = entry.ifa_next;
            if entry.ifa_addr.is_null() || entry.ifa_netmask.is_null() || entry.ifa_flags & libc::IFF_UP as u32 == 0 {
                continue;
            }
            if i32::from((*entry.ifa_addr).sa_family) != libc::AF_INET {
                continue;
            }
            let address = Ipv4Addr::from(u32::from_be((*(entry.ifa_addr as *const libc::sockaddr_in)).sin_addr.s_addr));
            let mask = Ipv4Addr::from(u32::from_be((*(entry.ifa_netmask as *const libc::sockaddr_in)).sin_addr.s_addr));
            if address.is_loopback() {
                continue;
            }
            networks.push(LocalNetwork {
                interface: CStr::from_ptr(entry.ifa_name).to_string_lossy().into_owned(),
                address,
                mask,
            });
        }
        libc::freeifaddrs(first);
    }
    networks
}

/// How this Mac stands to an address.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Route {
    /// One of this Mac's networks holds it (by its interface).
    OnNetwork(String),
    /// A private address on none of this Mac's networks: a LAN elsewhere, or the inside of a jump host or NAT.
    NotOnNetwork,
    /// A Tailscale address, and this Mac isn't on Tailscale.
    NoTailscale,
    /// Can't tell (a public address, a host name, IPv6, or Tailscale with this Mac on it).
    Unknown,
}

pub fn route_to(host: &str, networks: &[LocalNetwork]) -> Route {
    let Ok(ip) = host.parse::<Ipv4Addr>() else {
        return Route::Unknown;
    };
    if let Some(network) = networks.iter().find(|n| n.contains(ip)) {
        return Route::OnNetwork(network.interface.clone());
    }
    if is_tailscale(ip) {
        return if networks.iter().any(|n| is_tailscale(n.address)) {
            Route::Unknown
        } else {
            Route::NoTailscale
        };
    }
    if ip.is_private() || ip.is_link_local() {
        Route::NotOnNetwork
    } else {
        Route::Unknown
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn network(interface: &str, address: &str, mask: &str) -> LocalNetwork {
        LocalNetwork {
            interface: interface.to_owned(),
            address: address.parse().unwrap(),
            mask: mask.parse().unwrap(),
        }
    }

    #[test]
    fn judges_an_address_by_this_macs_networks() {
        let lan = vec![network("en0", "192.168.1.23", "255.255.255.0")];
        assert_eq!(route_to("192.168.1.40", &lan), Route::OnNetwork("en0".into()));
        assert_eq!(route_to("10.0.3.7", &lan), Route::NotOnNetwork);
        assert_eq!(route_to("172.20.0.5", &lan), Route::NotOnNetwork);
        assert_eq!(route_to("100.101.1.2", &lan), Route::NoTailscale);
        assert_eq!(route_to("203.0.113.9", &lan), Route::Unknown);
        assert_eq!(route_to("mac.lan", &lan), Route::Unknown);

        let tailscale = vec![
            network("en0", "192.168.1.23", "255.255.255.0"),
            network("utun4", "100.70.0.1", "255.255.255.255"),
        ];
        assert_eq!(route_to("100.101.1.2", &tailscale), Route::Unknown);
    }

    #[test]
    fn describes_a_network() {
        assert_eq!(network("en0", "192.168.1.23", "255.255.255.0").describe(), "en0 192.168.1.23/24");
        assert_eq!(
            network("utun4", "100.70.0.1", "255.255.255.255").describe(),
            "utun4 100.70.0.1 (Tailscale)"
        );
    }

    #[test]
    fn reads_this_macs_networks() {
        // Whatever the host has; none of them loopback.
        assert!(local_networks().iter().all(|n| !n.address.is_loopback()));
    }
}
