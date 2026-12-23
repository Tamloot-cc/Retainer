/** The name cookies and routing go by. DNS lets a name end in a dot, and it is still the same host. */
export const hostnameOf = (url: string) => new URL(url).hostname.replace(/\.$/, '');
