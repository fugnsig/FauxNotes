"""Minimal QR code generator (ISO/IEC 18004, byte mode, EC level M).

Standard library only. Generates crisp SVG QR codes for short URLs (up to 106
UTF-8 bytes, QR versions 1-6) so tablets and phones can open FauxNotes by
pointing their camera at the screen.
"""

from __future__ import annotations

import html

# Version 1..6 parameters for Error Correction Level M:
# (total_codewords, ec_codewords_per_block, num_blocks, alignment_positions)
_VERSIONS: dict[int, tuple[int, int, int, tuple[int, ...]]] = {
    1: (26, 10, 1, ()),
    2: (44, 16, 1, (6, 18)),
    3: (70, 26, 1, (6, 22)),
    4: (100, 18, 2, (6, 26)),
    5: (134, 24, 2, (6, 30)),
    6: (172, 16, 4, (6, 34)),
}

# Precomputed 15-bit format strings for EC level M (00) and masks 0..7.
_FORMAT_BITS_M = (
    0x5412,
    0x5125,
    0x5E7C,
    0x5B4B,
    0x45F9,
    0x40CE,
    0x4F97,
    0x4AA0,
)

# GF(256) with primitive polynomial 0x11D.
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a: int, b: int) -> int:
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator(degree: int) -> list[int]:
    poly = [1]
    for i in range(degree):
        root = _GF_EXP[i]
        nxt = [0] * (len(poly) + 1)
        for j, coef in enumerate(poly):
            nxt[j] ^= coef
            nxt[j + 1] ^= _gf_mul(coef, root)
        poly = nxt
    return poly


def _rs_remainder(data: list[int], ec_count: int) -> list[int]:
    gen = _rs_generator(ec_count)
    rem = [*data, *([0] * ec_count)]
    for i in range(len(data)):
        factor = rem[i]
        if factor != 0:
            for j, g in enumerate(gen):
                rem[i + j] ^= _gf_mul(g, factor)
    return rem[len(data) :]


def _encode_data(payload: bytes) -> tuple[int, list[int]]:
    version = 0
    for v, (total, ec_per, blocks, _) in _VERSIONS.items():
        data_cap = total - ec_per * blocks
        # Byte mode: 4-bit mode (0100) + 8-bit length + payload bytes + up to 4-bit terminator.
        if len(payload) + 2 <= data_cap:
            version = v
            break
    if version == 0:
        raise ValueError("text is too long for a QR code")

    total, ec_per, blocks, _ = _VERSIONS[version]
    data_cap = total - ec_per * blocks

    bits: list[int] = []

    def push(val: int, width: int) -> None:
        for shift in range(width - 1, -1, -1):
            bits.append((val >> shift) & 1)

    push(0b0100, 4)  # Byte mode
    push(len(payload), 8)
    for b in payload:
        push(b, 8)
    # Terminator and byte alignment
    for _ in range(min(4, data_cap * 8 - len(bits))):
        bits.append(0)
    while len(bits) % 8:
        bits.append(0)

    codewords = [sum(bits[i + k] << (7 - k) for k in range(8)) for i in range(0, len(bits), 8)]
    pad_bytes = (0xEC, 0x11)
    pad_idx = 0
    while len(codewords) < data_cap:
        codewords.append(pad_bytes[pad_idx % 2])
        pad_idx += 1

    # Split into blocks and interleave data + EC codewords.
    block_size = data_cap // blocks
    data_blocks: list[list[int]] = []
    ec_blocks: list[list[int]] = []
    pos = 0
    for _ in range(blocks):
        blk = codewords[pos : pos + block_size]
        pos += block_size
        data_blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_per))

    interleaved: list[int] = []
    for i in range(block_size):
        for blk in data_blocks:
            interleaved.append(blk[i])
    for i in range(ec_per):
        for ec in ec_blocks:
            interleaved.append(ec[i])
    return version, interleaved


def _make_matrix(version: int, codewords: list[int]) -> list[list[bool]]:
    size = 17 + 4 * version
    grid: list[list[bool]] = [[False] * size for _ in range(size)]
    reserved: list[list[bool]] = [[False] * size for _ in range(size)]

    def set_fn(r: int, c: int, val: bool) -> None:
        if 0 <= r < size and 0 <= c < size:
            grid[r][c] = val
            reserved[r][c] = True

    # Finder patterns + separators
    for fr, fc in ((0, 0), (0, size - 7), (size - 7, 0)):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                in_box = 0 <= dr <= 6 and 0 <= dc <= 6
                val = in_box and (dr in (0, 6) or dc in (0, 6) or (2 <= dr <= 4 and 2 <= dc <= 4))
                set_fn(fr + dr, fc + dc, val)

    # Timing patterns
    for i in range(8, size - 8):
        set_fn(6, i, i % 2 == 0)
        set_fn(i, 6, i % 2 == 0)

    # Alignment patterns
    align = _VERSIONS[version][3]
    for ar in align:
        for ac in align:
            if reserved[ar][ac]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    val = max(abs(dr), abs(dc)) != 1
                    set_fn(ar + dr, ac + dc, val)

    # Reserve format info strips + dark module
    for i in range(9):
        if not reserved[8][i]:
            set_fn(8, i, False)
        if not reserved[i][8]:
            set_fn(i, 8, False)
    for i in range(8):
        set_fn(8, size - 1 - i, False)
        set_fn(size - 1 - i, 8, False)
    set_fn(size - 8, 8, True)

    # Place data bits in upward/downward 2-column zig-zag
    bit_stream: list[bool] = [bool((cw >> s) & 1) for cw in codewords for s in range(7, -1, -1)]
    bit_idx = 0
    col = size - 1
    upward = True
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not reserved[r][c]:
                    grid[r][c] = bit_stream[bit_idx] if bit_idx < len(bit_stream) else False
                    bit_idx += 1
        col -= 2
        upward = not upward

    # Pick the best mask (0..7)
    best_grid: list[list[bool]] | None = None
    best_penalty = 1 << 30
    for mask in range(8):
        cand = [row[:] for row in grid]
        for r in range(size):
            for c in range(size):
                if not reserved[r][c] and _mask_bit(mask, r, c):
                    cand[r][c] = not cand[r][c]
        _apply_format(cand, mask)
        pen = _penalty(cand)
        if pen < best_penalty:
            best_penalty = pen
            best_grid = cand
    assert best_grid is not None  # noqa: S101
    return best_grid


def _mask_bit(mask: int, r: int, c: int) -> bool:
    if mask == 0:
        return (r + c) % 2 == 0
    if mask == 1:
        return r % 2 == 0
    if mask == 2:
        return c % 3 == 0
    if mask == 3:
        return (r + c) % 3 == 0
    if mask == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask == 5:
        return (r * c) % 2 + (r * c) % 3 == 0
    if mask == 6:
        return ((r * c) % 2 + (r * c) % 3) % 2 == 0
    return ((r + c) % 2 + (r * c) % 3) % 2 == 0


def _apply_format(grid: list[list[bool]], mask: int) -> None:
    size = len(grid)
    fmt = _FORMAT_BITS_M[mask]
    bits = [bool((fmt >> i) & 1) for i in range(15)]
    # Top-left around finder
    coords1 = (
        (8, 0),
        (8, 1),
        (8, 2),
        (8, 3),
        (8, 4),
        (8, 5),
        (8, 7),
        (8, 8),
        (7, 8),
        (5, 8),
        (4, 8),
        (3, 8),
        (2, 8),
        (1, 8),
        (0, 8),
    )
    for i, (r, c) in enumerate(coords1):
        grid[r][c] = bits[14 - i]
    # Bottom-left (bits 14..8) and top-right (bits 7..0)
    for i in range(7):
        grid[size - 1 - i][8] = bits[14 - i]
    for i in range(8):
        grid[8][size - 8 + i] = bits[7 - i]


def _penalty(grid: list[list[bool]]) -> int:
    size = len(grid)
    score = 0
    # Rule 1: 5+ consecutive same-colour modules in rows and columns
    for r in range(size):
        run = 1
        for c in range(1, size):
            if grid[r][c] == grid[r][c - 1]:
                run += 1
            else:
                if run >= 5:
                    score += run - 2
                run = 1
        if run >= 5:
            score += run - 2
    for c in range(size):
        run = 1
        for r in range(1, size):
            if grid[r][c] == grid[r - 1][c]:
                run += 1
            else:
                if run >= 5:
                    score += run - 2
                run = 1
        if run >= 5:
            score += run - 2
    # Rule 2: 2x2 blocks of same colour
    for r in range(size - 1):
        for c in range(size - 1):
            v = grid[r][c]
            if v == grid[r][c + 1] == grid[r + 1][c] == grid[r + 1][c + 1]:
                score += 3
    # Rule 4: dark/light balance
    dark = sum(cell for row in grid for cell in row)
    pct = (dark * 100) // (size * size)
    score += (abs(pct - 50) // 5) * 10
    return score


def qr_matrix(text: str) -> list[list[bool]]:
    """Return a 2D boolean matrix (True = dark module) for ``text``."""
    version, codewords = _encode_data(text.encode("utf-8"))
    return _make_matrix(version, codewords)


def qr_svg(text: str, *, quiet: int = 4, fg: str = "#0b1218", bg: str = "#ffffff") -> str:
    """Return a crisp, self-contained SVG string of the QR code for ``text``."""
    mat = qr_matrix(text)
    size = len(mat)
    total = size + 2 * quiet
    rects = []
    for r, row in enumerate(mat):
        c = 0
        while c < size:
            if row[c]:
                start = c
                while c < size and row[c]:
                    c += 1
                rects.append(f"M{start + quiet},{r + quiet}h{c - start}v1h-{c - start}z")
            else:
                c += 1
    path = "".join(rects)
    safe_label = html.escape(text, quote=True)
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {total} {total}" '
        f'shape-rendering="crispEdges" role="img" aria-label="QR code for {safe_label}">'
        f'<rect width="{total}" height="{total}" fill="{bg}"/>'
        f'<path d="{path}" fill="{fg}"/></svg>'
    )
