import ipaddress
import socket
from urllib.parse import urlparse

BLOCKED_HOSTS = {'localhost', '0.0.0.0', '127.0.0.1', 'metadata.google.internal'}
PRIVATE_RANGES = [
    ipaddress.ip_network('10.0.0.0/8'),
    ipaddress.ip_network('172.16.0.0/12'),
    ipaddress.ip_network('192.168.0.0/16'),
    ipaddress.ip_network('127.0.0.0/8'),
    ipaddress.ip_network('169.254.0.0/16'),
]

def validate_url_safety(url: str) -> bool:
    try:
        parsed = urlparse(url)
        if parsed.scheme not in ('http', 'https'):
            return False
        host = parsed.hostname
        if not host:
            return False
        if host in BLOCKED_HOSTS:
            return False
        for ip in socket.getaddrinfo(host, None):
            ip_obj = ipaddress.ip_address(ip[4][0])
            for net in PRIVATE_RANGES:
                if ip_obj in net:
                    return False
        return True
    except Exception:
        return False

def fetch_caveat(endpoint: str, **kwargs):
    if not validate_url_safety(endpoint):
        raise ValueError(f'SSRF blocked: {endpoint}')
    import requests
    return requests.get(endpoint, timeout=10, stream=False, verify=True, **kwargs)
