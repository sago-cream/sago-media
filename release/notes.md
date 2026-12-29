## What's Changed

- Upload retries now tell Sago Drop when a transfer is still in progress or a file needs to be shared again.
- Storage cleanup coordinates with pin updates and stops deleting files as soon as it reaches its emergency space target.
- Large media libraries take fewer filesystem scans to clean up, and startup skips redundant device credential writes.
