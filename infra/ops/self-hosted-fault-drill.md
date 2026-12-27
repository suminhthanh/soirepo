# Self-hosted runner fault drill

This drill is local and simulated until a trusted private controller and
disposable JIT runner are authorized. It covers 100 bounded items, one duplicate
dispatch, one hung worker, one bad artifact digest, and one kill during upload.

The expected result is one accepted generation per work, no quota increase, no
stale publication, no orphan resource after the independent TTL sweep, and no
artifact containing source, credentials, transcript, or personal data. The
simulator records the dispatch nonce, generation, lease owner, artifact digest,
cleanup label, and final reconciliation decision.

