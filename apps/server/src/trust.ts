import { BlockList, isIP } from 'node:net'

const family = (version: number) => version === 4 ? 'ipv4' : 'ipv6'

const mapped = new BlockList()
mapped.addSubnet('::ffff:0:0', 96, 'ipv6')

export function isTrusted(remoteAddress: string | undefined, networks: readonly string[]): boolean {
  if (!remoteAddress) return false
  const version = isIP(remoteAddress)
  if (!version) return false

  // BlockList checks IPv4-mapped IPv6 addresses against IPv4 subnets as well.
  const blocks = new BlockList()
  for (const network of networks) {
    const match = /^([^/]+)\/(\d{1,3})$/.exec(network)
    if (!match) continue
    const address = match[1]!
    const bits = Number(match[2])
    const subnetVersion = isIP(address)
    if (!subnetVersion || bits > (subnetVersion === 4 ? 32 : 128)) continue
    // IPv4 addresses can match a mapped subnet, but not a native IPv6 subnet.
    if (version === 4 && subnetVersion === 6 && (bits < 96 || !mapped.check(address, 'ipv6'))) continue
    blocks.addSubnet(address, bits, family(subnetVersion))
  }
  return blocks.check(remoteAddress, family(version))
}
