# E7: reference vectors from independent implementations, for vectors.mjs.
#
#   pip install mmh3 xxhash        (mmh3 5.3.1 and xxhash 4.1.0 were used; both wrap the C originals)
#   python reference.py > reference-vectors.json
#
# Inputs are byte strings of every length from 0 to 80, then 255, 256 and 1000,
# with byte i equal to (i * 7 + 3) mod 256, so every tail length is covered.
import hashlib, json
import mmh3, xxhash

rows = []
for n in list(range(81)) + [255, 256, 1000]:
    data = bytes((i * 7 + 3) & 255 for i in range(n))
    rows.append({
        "length": n,
        "murmur3x86": mmh3.mmh3_x86_128_digest(data, 0).hex(),
        "murmur3x64": mmh3.mmh3_x64_128_digest(data, 0).hex(),
        "xxh32x4": "".join(xxhash.xxh32(data, seed=s).hexdigest() for s in range(4)),
        "sha256x128": hashlib.sha256(data).hexdigest()[:32],
    })
print(json.dumps(rows, indent=0))
