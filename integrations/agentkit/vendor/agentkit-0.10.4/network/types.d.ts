// Vendored from @coinbase/agentkit 0.10.4, dist/network/types.d.ts, unchanged below this header.
// sha256 of the original file: d54cc548046b1a11af29c7071f8620d2e18e0e8324e5d159adfd6355fbae01e5

/**
 * Network is the network that the wallet provider is connected to.
 */
export interface Network {
    /**
     * The protocol family of the network.
     */
    protocolFamily: string;
    /**
     * The network ID of the network.
     */
    networkId?: string;
    /**
     * The chain ID of the network.
     */
    chainId?: string;
}
