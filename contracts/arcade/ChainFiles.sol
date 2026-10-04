// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title ChainFiles
 * @notice Files stored on the chain itself — the bytes, not a link to them.
 *
 * HOW THE BYTES ARE STORED, AND WHY NOT IN STORAGE
 *   Writing a byte to contract storage costs about 625 gas. Writing it as
 *   contract CODE costs 200. For a megabyte that is the difference between
 *   roughly 650,000,000 gas and 200,000,000 — the first does not fit in any
 *   sensible number of blocks on an 8,000,000 gas limit, and the second does.
 *
 *   So each chunk is deployed as its own contract whose entire runtime body is
 *   the data, preceded by a single STOP byte so that nothing can ever be
 *   executed by calling it. This is the SSTORE2 pattern. The deployment is nine
 *   bytes of preamble:
 *
 *     61 LLLL   PUSH2 length          (data length + 1, for the STOP)
 *     80        DUP1
 *     60 0A     PUSH1 10              (where the runtime begins)
 *     3D        RETURNDATASIZE  (= 0) (cheaper than PUSH1 0)
 *     39        CODECOPY
 *     3D        RETURNDATASIZE  (= 0)
 *     F3        RETURN
 *     00        STOP                  — first byte of the stored runtime
 *
 *   The happy consequence is that reading needs no contract call at all. The
 *   data IS the code, so anything that can call eth_getCode can fetch a chunk —
 *   including a browser with no libraries, which is exactly what reads this.
 *
 * WHY THE HASH IS CHECKED HERE RATHER THAN TRUSTED
 *   A declared hash that nobody verifies is a comment. putFile reassembles the
 *   chunks and runs the SHA-256 precompile over them, so the stored hash is one
 *   the chain has confirmed rather than one the uploader asserted. A reader can
 *   then fetch the chunks, hash them in the browser with SubtleCrypto, and
 *   compare against a number that was checked on the way in.
 *
 *   SHA-256 rather than keccak because a browser has SHA-256 built in and
 *   keccak would mean shipping a library to verify a page whose whole point is
 *   that it needs nothing.
 *
 * WHO CAN WRITE
 *   Uploading a megabyte takes dozens of transactions, which is not something
 *   to do from a hardware wallet. So a WRITER_ROLE key does the upload and the
 *   admin — which is hardware — can take that role away afterwards, or call
 *   freeze() to end writing permanently for everyone including itself.
 *
 *   freeze() goes one way. An owner who can unfreeze never really gave the
 *   power up, which is the same reasoning as GameNFT's metadata freeze.
 */
contract ChainFiles is AccessControl {
    bytes32 public constant WRITER_ROLE = keccak256("WRITER_ROLE");

    /// @notice The most one chunk can hold. EIP-170 caps contract code at
    ///         24,576 bytes and one of those is the STOP.
    uint256 public constant MAX_CHUNK = 24_575;

    struct FileInfo {
        uint256 size;
        bytes32 sha256Hash;
        string contentType;
        uint64 updatedAt;
        bool exists;
    }

    mapping(bytes32 => FileInfo) private _info;
    mapping(bytes32 => address[]) private _chunks;

    /// @notice Every path ever written, so a reader can enumerate without logs.
    string[] private _paths;

    /// @notice Once true, nothing can ever be written again. There is no way back.
    bool public frozen;

    event ChunkWritten(address indexed pointer, uint256 size);
    event FileWritten(string path, uint256 size, bytes32 sha256Hash, uint256 chunks);
    event Frozen();

    error IsFrozen();
    error EmptyPath();
    error EmptyFile();
    error ChunkTooBig(uint256 size);
    error ChunkDeployFailed();
    error HashMismatch(bytes32 got, bytes32 declared);
    error NoSuchFile();

    constructor(address admin, address writer) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        if (writer != address(0)) _grantRole(WRITER_ROLE, writer);
    }

    // ---------------------------------------------------------------------
    // Writing
    // ---------------------------------------------------------------------

    /// @notice Store one chunk of bytes as its own contract.
    function write(bytes calldata data) public onlyRole(WRITER_ROLE) returns (address pointer) {
        if (frozen) revert IsFrozen();
        if (data.length == 0) revert EmptyFile();
        if (data.length > MAX_CHUNK) revert ChunkTooBig(data.length);

        bytes memory code = abi.encodePacked(
            hex"61", uint16(data.length + 1), hex"80600A3D393DF300", data
        );
        assembly { pointer := create(0, add(code, 0x20), mload(code)) }
        if (pointer == address(0)) revert ChunkDeployFailed();

        emit ChunkWritten(pointer, data.length);
    }

    /// @notice Several chunks in one transaction, which is how an upload of any
    ///         size is actually done without paying 21,000 gas per 24KB.
    function writeMany(bytes[] calldata parts)
        external onlyRole(WRITER_ROLE) returns (address[] memory pointers)
    {
        pointers = new address[](parts.length);
        for (uint256 i = 0; i < parts.length; i++) pointers[i] = write(parts[i]);
    }

    /**
     * @notice Point a path at an ordered list of chunks.
     * @dev Reassembles them and checks the SHA-256 on chain. A file whose
     *      chunks do not hash to what was declared is refused outright rather
     *      than stored with a hash that lies about it.
     */
    function putFile(
        string calldata path,
        address[] calldata chunks,
        bytes32 sha256Hash,
        string calldata contentType
    ) external onlyRole(WRITER_ROLE) {
        if (frozen) revert IsFrozen();
        if (bytes(path).length == 0) revert EmptyPath();
        if (chunks.length == 0) revert EmptyFile();

        bytes memory body = _concat(chunks);
        bytes32 got = sha256(body);
        if (got != sha256Hash) revert HashMismatch(got, sha256Hash);

        bytes32 key = keccak256(bytes(path));
        if (!_info[key].exists) _paths.push(path);
        _info[key] = FileInfo({
            size: body.length,
            sha256Hash: sha256Hash,
            contentType: contentType,
            updatedAt: uint64(block.timestamp),
            exists: true
        });
        _chunks[key] = chunks;

        emit FileWritten(path, body.length, sha256Hash, chunks.length);
    }

    /// @notice End writing, for everyone, permanently.
    function freeze() external onlyRole(DEFAULT_ADMIN_ROLE) {
        frozen = true;
        emit Frozen();
    }

    // ---------------------------------------------------------------------
    // Reading
    // ---------------------------------------------------------------------

    function fileCount() external view returns (uint256) { return _paths.length; }

    function pathAt(uint256 i) external view returns (string memory) { return _paths[i]; }

    /// @notice Every path, for a reader that wants the whole manifest at once.
    function allPaths() external view returns (string[] memory) { return _paths; }

    function info(string calldata path) external view returns (FileInfo memory f) {
        f = _info[keccak256(bytes(path))];
        if (!f.exists) revert NoSuchFile();
    }

    /**
     * @notice The chunk addresses for a path.
     * @dev This is the call a browser makes. It then fetches each address with
     *      eth_getCode and drops the leading STOP byte — no contract call, no
     *      ABI decoding of a megabyte, and no library.
     */
    function chunksOf(string calldata path) external view returns (address[] memory) {
        bytes32 key = keccak256(bytes(path));
        if (!_info[key].exists) revert NoSuchFile();
        return _chunks[key];
    }

    /**
     * @notice The whole file, reassembled.
     * @dev Convenience for other contracts and for anything that would rather
     *      make one call. A large file makes this an expensive view and some
     *      RPC providers will refuse the response size, which is why the page
     *      uses chunksOf and eth_getCode instead.
     */
    function read(string calldata path) external view returns (bytes memory) {
        bytes32 key = keccak256(bytes(path));
        if (!_info[key].exists) revert NoSuchFile();
        return _concat(_chunks[key]);
    }

    // ---------------------------------------------------------------------

    function _concat(address[] memory chunks) private view returns (bytes memory out) {
        uint256 total;
        for (uint256 i = 0; i < chunks.length; i++) {
            uint256 len = chunks[i].code.length;
            // A pointer with no code is a chunk that was never deployed, and
            // concatenating nothing for it would produce a shorter file that
            // still hashed to something. The hash check would catch it, but
            // failing here says which chunk rather than which file.
            if (len == 0) revert ChunkDeployFailed();
            total += len - 1;
        }
        out = new bytes(total);
        uint256 at;
        for (uint256 i = 0; i < chunks.length; i++) {
            address p = chunks[i];
            uint256 len = p.code.length - 1;
            assembly { extcodecopy(p, add(add(out, 0x20), at), 1, len) }
            at += len;
        }
    }
}
