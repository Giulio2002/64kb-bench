// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract ExtcodesizeScanner {
    address public constant FIRST_CONTRACT = 0x6400000000000000000000000000000000000000;
    address public constant LAST_CONTRACT = 0x640000000000000000000000000000000000eA5f;
    uint256 public constant EXPECTED_CODE_SIZE = 63 * 1024;

    address public nextContract = FIRST_CONTRACT;

    uint256 public lastStride;
    address public lastFromContract;
    address public lastToContract;
    uint256 public lastVisited;
    uint256 public lastTotalCodeBytes;
    uint256 public lastMismatches;
    address public lastVisitedContract;

    uint256 public aggregateVisited;
    uint256 public aggregateTotalCodeBytes;
    uint256 public aggregateMismatches;

    error ZeroStride();
    error InvalidStart(address start);
    error InvalidRange(address from, address to);
    error AlreadyComplete();

    event CursorReset(address indexed nextContract);

    event ScanRangeComplete(
        uint256 indexed stride,
        address indexed fromContract,
        address indexed toContract,
        uint256 visited,
        uint256 totalCodeBytes,
        uint256 mismatches,
        address lastVisitedContract,
        address nextContract
    );

    function reset() external {
        reset(FIRST_CONTRACT);
    }

    function reset(address start) public {
        uint256 first = uint160(FIRST_CONTRACT);
        uint256 last = uint160(LAST_CONTRACT);
        uint256 startValue = uint160(start);

        if (startValue < first || startValue > last + 1) revert InvalidStart(start);

        nextContract = start;
        lastStride = 0;
        lastFromContract = address(0);
        lastToContract = address(0);
        lastVisited = 0;
        lastTotalCodeBytes = 0;
        lastMismatches = 0;
        lastVisitedContract = address(0);
        aggregateVisited = 0;
        aggregateTotalCodeBytes = 0;
        aggregateMismatches = 0;

        emit CursorReset(start);
    }

    function scanTo(
        address to
    ) external returns (uint256 visited, uint256 totalCodeBytes, uint256 mismatches) {
        return scanTo(to, 1);
    }

    function scanTo(
        address to,
        uint256 stride
    ) public returns (uint256 visited, uint256 totalCodeBytes, uint256 mismatches) {
        if (stride == 0) revert ZeroStride();

        uint256 first = uint160(FIRST_CONTRACT);
        uint256 last = uint160(LAST_CONTRACT);
        uint256 from = uint160(nextContract);
        uint256 limit = uint160(to);
        uint256 expected = EXPECTED_CODE_SIZE;
        uint256 visitedContract;

        if (from > last) revert AlreadyComplete();
        if (from < first || limit < from || limit > last) revert InvalidRange(nextContract, to);

        assembly {
            for {
                let current := from
            } iszero(gt(current, limit)) {

            } {
                let size := extcodesize(current)

                visited := add(visited, 1)
                totalCodeBytes := add(totalCodeBytes, size)
                mismatches := add(mismatches, iszero(eq(size, expected)))
                visitedContract := current

                let next := add(current, stride)
                let done := or(gt(next, limit), lt(next, current))

                if done {
                    current := add(limit, 1)
                }

                if iszero(done) {
                    current := next
                }
            }
        }

        address fromContract = nextContract;
        address next = address(uint160(limit + 1));

        nextContract = next;
        lastStride = stride;
        lastFromContract = fromContract;
        lastToContract = to;
        lastVisited = visited;
        lastTotalCodeBytes = totalCodeBytes;
        lastMismatches = mismatches;
        lastVisitedContract = address(uint160(visitedContract));
        aggregateVisited += visited;
        aggregateTotalCodeBytes += totalCodeBytes;
        aggregateMismatches += mismatches;

        emit ScanRangeComplete(
            stride,
            fromContract,
            to,
            visited,
            totalCodeBytes,
            mismatches,
            address(uint160(visitedContract)),
            next
        );
    }
}
