def normalize_oauth_key(query_val: str) -> str:
    """Sanitize and strip trailing slashes to prevent OAuth credential key collisions."""
    if not query_val:
        return ""
    return query_val.rstrip("/")


def generate_oauth_cache_key(base_key: str, query_val: str) -> str:
    """Generate a safe OAuth cache key with normalized query value."""
    normalized = normalize_oauth_key(query_val)
    return f"{base_key}:{normalized}"


# Example usage demonstrating the fix
if __name__ == "__main__":
    # Before fix: these would generate DIFFERENT cache keys (collision risk)
    key_with_slash = generate_oauth_cache_key("oauth:user", "123/")
    key_without_slash = generate_oauth_cache_key("oauth:user", "123")
    
    print(f"Key with slash: {key_with_slash}")
    print(f"Key without slash: {key_without_slash}")
    print(f"Keys match: {key_with_slash == key_without_slash}")
    # After fix: both generate the SAME normalized key
