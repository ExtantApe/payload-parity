import { BlockList, isIP } from 'node:net'

const family = (version: number) => version === 4 ? 'ipv4' : 'ipv6'

const mapped = new BlockList()
mapped.addSubnet('::ffff:0:0', 96, 'ipv6')

const loopback = new BlockList()
loopback.addSubnet('127.0.0.0', 8, 'ipv4')
loopback.addAddress('::1', 'ipv6')

export function isLoopback(host: string): boolean {
  const version = isIP(host)
  return host.toLowerCase() === 'localhost' || (version !== 0 && loopback.check(host, family(version)))
}

export function compileTrustedNetworks(networks: readonly string[]): (remoteAddress: string | undefined) => boolean {
  // BlockList checks IPv4-mapped IPv6 addresses against IPv4 subnets as well.
  const blocks = new BlockList()
  const ipv4Blocks = new BlockList()
  for (const network of networks) {
    const match = /^([^/]+)\/(\d{1,3})$/.exec(network)
    const address = match?.[1] ?? ''
    const bits = Number(match?.[2])
    const subnetVersion = isIP(address)
    if (!subnetVersion || bits < 1 || bits > (subnetVersion === 4 ? 32 : 128)) {
      throw new Error(`Invalid trusted network "${network}": expected a CIDR with a nonzero prefix within the address family's range`)
    }
    blocks.addSubnet(address, bits, family(subnetVersion))
    // IPv4 addresses can match a mapped subnet, but not a native IPv6 subnet.
    if (subnetVersion === 4 || (bits >= 96 && mapped.check(address, 'ipv6'))) {
      ipv4Blocks.addSubnet(address, bits, family(subnetVersion))
    }
  }
  return (remoteAddress) => {
    if (!remoteAddress) return false
    const version = isIP(remoteAddress)
    if (version === 4) return ipv4Blocks.check(remoteAddress, 'ipv4')
    return version === 6 && blocks.check(remoteAddress, 'ipv6')
  }
}

export function isTrusted(remoteAddress: string | undefined, networks: readonly string[]): boolean {
  return compileTrustedNetworks(networks)(remoteAddress)
}
