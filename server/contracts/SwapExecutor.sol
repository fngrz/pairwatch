// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity ^0.8.24;

/// SwapExecutor — NEVER DEPLOYED. Its bytecode is injected at a made-up address
/// through an eth_call state override (server/src/chain/swap-sim.ts), together
/// with a faked balance of the input token, so a snapshot tick can EXECUTE the
/// real swap of a pool at the pinned block and read back two things the quoter
/// cannot give: the output of the actual swap path (token transfers included)
/// and the gas it burned.
///
/// Every sim* entry runs the swap in a sub-call that always reverts with the
/// result, so legs batched into one eth_call cannot see each other's price
/// impact (and the EIP-2929 warm/cold access list is rolled back with it — each
/// leg is measured cold, like a transaction of its own).
///
/// Recompile: see server/src/chain/swap-executor.ts.

interface IV3Pool {
    function swap(address recipient, bool zeroForOne, int256 amountSpecified, uint160 sqrtPriceLimitX96, bytes calldata data)
        external returns (int256 amount0, int256 amount1);
}

struct PoolKey { address currency0; address currency1; uint24 fee; int24 tickSpacing; address hooks; }
struct SwapParams { bool zeroForOne; int256 amountSpecified; uint160 sqrtPriceLimitX96; }

interface IPoolManager {
    function unlock(bytes calldata data) external returns (bytes memory);
    function swap(PoolKey memory key, SwapParams memory params, bytes calldata hookData) external returns (int256 balanceDelta);
    function sync(address currency) external;
    function settle() external payable returns (uint256);
    function take(address currency, address to, uint256 amount) external;
}

contract SwapExecutor {
    error Result(uint256 amountOut, uint256 gasUsed);

    uint160 private constant MIN_SQRT = 4295128739 + 1;
    uint160 private constant MAX_SQRT = 1461446703485210103287273052203988822378723970342 - 1;

    // ── Uniswap-v3-style pools (Uniswap v3, PancakeSwap v3, Aerodrome Slipstream) ──

    function simV3(address pool, address tokenIn, bool zeroForOne, uint256 amountIn)
        external returns (uint256 amountOut, uint256 gasUsed)
    {
        try this.runV3(pool, tokenIn, zeroForOne, amountIn) {} catch (bytes memory r) { return _result(r); }
    }

    function runV3(address pool, address tokenIn, bool zeroForOne, uint256 amountIn) external {
        uint256 g = gasleft();
        (int256 a0, int256 a1) = IV3Pool(pool).swap(
            address(this), zeroForOne, int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT, abi.encode(tokenIn));
        uint256 used = g - gasleft();
        revert Result(uint256(-(zeroForOne ? a1 : a0)), used);
    }

    /// The pool's swap callback, whatever the fork names it
    /// (uniswapV3SwapCallback / pancakeV3SwapCallback / …): pay what is owed.
    fallback(bytes calldata input) external payable returns (bytes memory) {
        (int256 d0, int256 d1, bytes memory data) = abi.decode(input[4:], (int256, int256, bytes));
        address tokenIn = abi.decode(data, (address));
        _pay(tokenIn, msg.sender, uint256(d0 > 0 ? d0 : d1));
        return "";
    }

    // ── Uniswap v4 (singleton PoolManager) ──

    function simV4(address manager, PoolKey calldata key, bool zeroForOne, uint256 amountIn)
        external returns (uint256 amountOut, uint256 gasUsed)
    {
        try this.runV4(manager, key, zeroForOne, amountIn) {} catch (bytes memory r) { return _result(r); }
    }

    function runV4(address manager, PoolKey calldata key, bool zeroForOne, uint256 amountIn) external {
        uint256 g = gasleft();
        bytes memory ret = IPoolManager(manager).unlock(abi.encode(manager, key, zeroForOne, amountIn));
        uint256 used = g - gasleft();
        revert Result(abi.decode(ret, (uint256)), used);
    }

    function unlockCallback(bytes calldata data) external returns (bytes memory) {
        (address manager, PoolKey memory key, bool zeroForOne, uint256 amountIn) =
            abi.decode(data, (address, PoolKey, bool, uint256));
        IPoolManager pm = IPoolManager(manager);
        // negative amountSpecified = exact input
        int256 delta = pm.swap(key, SwapParams(zeroForOne, -int256(amountIn), zeroForOne ? MIN_SQRT : MAX_SQRT), "");
        int128 d0 = int128(delta >> 128);
        int128 d1 = int128(delta);
        (address cin, address cout, int128 din, int128 dout) =
            zeroForOne ? (key.currency0, key.currency1, d0, d1) : (key.currency1, key.currency0, d1, d0);
        uint256 owed = uint256(uint128(-din));
        uint256 out = uint256(uint128(dout));
        if (cin == address(0)) {
            pm.settle{value: owed}();
        } else {
            pm.sync(cin);
            _pay(cin, manager, owed);
            pm.settle();
        }
        pm.take(cout, address(this), out);
        return abi.encode(out);
    }

    // ── Anything else (propAMMs, v2-style pairs): fund, call, measure ──
    //
    // The venue's own swap entry point is called with calldata the adapter
    // built; the executor only supplies the input token — TRANSFERRED to `fund`
    // first (pools that read their own balance: WOOFi, v2 pairs) or APPROVED to
    // it (pools that pull) — and measures what arrived. The output is the
    // executor's tokenOut balance change, so no venue-specific return decoding.

    function simCall(address tokenIn, address tokenOut, uint256 amountIn, address fund, bool approve, address target, bytes calldata data)
        external returns (uint256 amountOut, uint256 gasUsed)
    {
        try this.runCall(tokenIn, tokenOut, amountIn, fund, approve, target, data) {} catch (bytes memory r) { return _result(r); }
    }

    function runCall(address tokenIn, address tokenOut, uint256 amountIn, address fund, bool approve, address target, bytes calldata data) external {
        uint256 before = _balance(tokenOut);
        uint256 g = gasleft();
        if (approve) {
            (bool okA, ) = tokenIn.call(abi.encodeWithSelector(0x095ea7b3, fund, amountIn));
            require(okA, "approve failed");
        } else {
            _pay(tokenIn, fund, amountIn);
        }
        (bool ok, bytes memory ret) = target.call(data);
        uint256 used = g - gasleft();
        if (!ok) { assembly { revert(add(ret, 32), mload(ret)) } }
        revert Result(_balance(tokenOut) - before, used);
    }

    // ── The transaction a user would send (a venue's router) ──
    //
    // Nothing is prepared in-call: the input balance AND the allowance the
    // router pulls through are state overrides, so the measured call touches
    // every account and slot cold, as a user's transaction would. `tokenOut`
    // is the zero address for native output.

    function simTx(address tokenOut, address target, uint256 value, bytes calldata data)
        external returns (uint256 amountOut, uint256 gasUsed)
    {
        try this.runTx(tokenOut, target, value, data) {} catch (bytes memory r) { return _result(r); }
    }

    function runTx(address tokenOut, address target, uint256 value, bytes calldata data) external {
        uint256 before = tokenOut == address(0) ? address(this).balance : _balance(tokenOut);
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = target.call{value: value}(data);
        uint256 used = g - gasleft();
        if (!ok) { assembly { revert(add(ret, 32), mload(ret)) } }
        uint256 nowBal = tokenOut == address(0) ? address(this).balance : _balance(tokenOut);
        revert Result(nowBal - before, used);
    }

    receive() external payable {}

    // ── internals ──

    function _balance(address token) private view returns (uint256 bal) {
        (bool ok, bytes memory ret) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        require(ok && ret.length >= 32, "balanceOf failed");
        bal = abi.decode(ret, (uint256));
    }

    /// transfer that tolerates tokens returning nothing.
    function _pay(address token, address to, uint256 amount) private {
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        require(ok && (ret.length == 0 || abi.decode(ret, (bool))), "transfer failed");
    }

    /// decode Result, or bubble up whatever the swap really reverted with.
    function _result(bytes memory r) private pure returns (uint256 amountOut, uint256 gasUsed) {
        if (r.length == 68 && bytes4(r) == Result.selector) {
            assembly { amountOut := mload(add(r, 36)) gasUsed := mload(add(r, 68)) }
        } else {
            assembly { revert(add(r, 32), mload(r)) }
        }
    }
}
