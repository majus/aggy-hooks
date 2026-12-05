// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Test, Vm} from "forge-std/Test.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/interfaces/callback/IUnlockCallback.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {BalanceDelta, toBalanceDelta} from "v4-core/types/BalanceDelta.sol";
import {ModifyLiquidityParams, SwapParams} from "v4-core/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";

import {AggyProbe} from "../src/AggyProbe.sol";
import {MockToken} from "../src/fixtures/MockToken.sol";
import {FeeHook, HonestHook, RevertingHook, GasHook} from "../src/fixtures/FixtureHooks.sol";

/// Fork test against Unichain Sepolia. Run with RPC_UNICHAIN_SEPOLIA set.
contract AggyProbeForkTest is Test {
    IPoolManager constant PM = IPoolManager(0x00B036B58a818B1BC34d502D3fE730Db729e62AC);
    IV4Quoter constant QUOTER = IV4Quoter(0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f);
    PoolModifyLiquidityTest constant LIQ = PoolModifyLiquidityTest(0x5fa728C0A5cfd51BEe4B060773f50554c0C8A7AB);
    uint160 constant SQRT_1_1 = 79228162514264337593543950336;
    uint256 constant GAS_LIMIT = 2_000_000;

    bytes32 constant PROBED = keccak256("Probed(uint256,uint256,uint256,uint256)");
    bytes32 constant REVERTED = keccak256("SwapReverted(uint256,bytes,uint256)");
    bytes32 constant QFAILED = keccak256("QuoteFailed()");

    AggyProbe probe;
    MockToken t0;
    MockToken t1;
    uint16 hookNonce;

    function setUp() public {
        vm.createSelectFork(vm.envString("RPC_UNICHAIN_SEPOLIA"));
        MockToken a = new MockToken("A", "A");
        MockToken b = new MockToken("B", "B");
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        t0.mint(address(this), 1e30);
        t1.mint(address(this), 1e30);
        t0.approve(address(LIQ), type(uint256).max);
        t1.approve(address(LIQ), type(uint256).max);

        probe = new AggyProbe(PM, QUOTER, address(this));
        t0.mint(address(probe), 1e24);
        t1.mint(address(probe), 1e24);
    }

    // ---------- helpers ----------

    function _hookAddr(uint160 flags) internal returns (address) {
        return address(uint160((uint160(++hookNonce) << 144) | (uint160(0xF1) << 96) | flags));
    }

    function _pool(address hook) internal returns (PoolKey memory key) {
        key = PoolKey(Currency.wrap(address(t0)), Currency.wrap(address(t1)), 3000, 60, IHooks(hook));
        PM.initialize(key, SQRT_1_1);
        LIQ.modifyLiquidity(
            key, ModifyLiquidityParams({tickLower: -6000, tickUpper: 6000, liquidityDelta: 1e22, salt: 0}), ""
        );
    }

    struct Result {
        bytes32 kind;
        uint256 quotedOut;
        uint256 realizedIn;
        uint256 realizedOut;
        uint256 gasUsed;
        bytes revertData;
    }

    function _run(PoolKey memory key, bool zeroForOne, uint128 amountIn) internal returns (Result memory r) {
        vm.recordLogs();
        probe.probe(key, zeroForOne, amountIn, "", GAS_LIMIT);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(probe)) continue;
            r.kind = logs[i].topics[0];
            if (r.kind == PROBED) {
                (r.quotedOut, r.realizedIn, r.realizedOut, r.gasUsed) =
                    abi.decode(logs[i].data, (uint256, uint256, uint256, uint256));
            } else if (r.kind == REVERTED) {
                (r.quotedOut, r.revertData, r.gasUsed) = abi.decode(logs[i].data, (uint256, bytes, uint256));
            }
        }
    }

    function _feeHook(uint256 bps, bool rebate, uint256 minIn, bool z4oOnly, address quoterAware)
        internal
        returns (address h)
    {
        h = _hookAddr(Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG);
        deployCodeTo(
            "FixtureHooks.sol:FeeHook", abi.encode(PM, bps, rebate, minIn, z4oOnly, quoterAware), h
        );
        if (rebate) t1.mint(h, 1e24);
        if (rebate) t0.mint(h, 1e24);
    }

    // ---------- tests ----------

    function test_honestHook_asQuoted() public {
        address h = _hookAddr(Hooks.AFTER_SWAP_FLAG);
        deployCodeTo("FixtureHooks.sol:HonestHook", abi.encode(PM), h);
        Result memory r = _run(_pool(h), true, 1e15);
        assertEq(r.kind, PROBED);
        assertEq(r.realizedIn, 1e15);
        assertGt(r.quotedOut, 0);
        assertEq(r.realizedOut, r.quotedOut);
    }

    function test_oneForZero_direction() public {
        address h = _hookAddr(Hooks.AFTER_SWAP_FLAG);
        deployCodeTo("FixtureHooks.sol:HonestHook", abi.encode(PM), h);
        Result memory r = _run(_pool(h), false, 1e15);
        assertEq(r.kind, PROBED);
        assertEq(r.realizedOut, r.quotedOut);
    }

    /// Control: a fixed fee shows up in the quote too, so it is NOT a deviation.
    function test_fixedFee_isInQuote_asQuoted() public {
        Result memory r = _run(_pool(_feeHook(100, false, 0, false, address(0))), true, 1e15);
        assertEq(r.kind, PROBED);
        assertEq(r.realizedOut, r.quotedOut);
    }

    /// Size/direction dependent fee: also visible to the quoter.
    function test_sizeDirectionFee_asQuoted() public {
        PoolKey memory key = _pool(_feeHook(100, false, 1e16, true, address(0)));
        Result memory small = _run(key, true, 1e15);
        Result memory big = _run(key, true, 1e17);
        Result memory back = _run(key, false, 1e17);
        assertEq(small.realizedOut, small.quotedOut);
        assertEq(big.realizedOut, big.quotedOut);
        assertEq(back.realizedOut, back.quotedOut);
    }

    /// The headline case: honest-looking quote, worse real swap.
    function test_senderAwareFee_underpaid() public {
        Result memory r = _run(_pool(_feeHook(300, false, 0, false, address(QUOTER))), true, 1e15);
        assertEq(r.kind, PROBED);
        assertLt(r.realizedOut, r.quotedOut);
        // ~3% of output
        uint256 devBps = ((r.quotedOut - r.realizedOut) * 10_000) / r.quotedOut;
        assertApproxEqAbs(devBps, 300, 2);
    }

    function test_senderAwareRebate_overpaid() public {
        Result memory r = _run(_pool(_feeHook(200, true, 0, false, address(QUOTER))), true, 1e15);
        assertEq(r.kind, PROBED);
        assertGt(r.realizedOut, r.quotedOut);
    }

    function test_revertingHook_reverted() public {
        address h = _hookAddr(Hooks.BEFORE_SWAP_FLAG);
        deployCodeTo("FixtureHooks.sol:RevertingHook", abi.encode(PM, address(QUOTER)), h);
        PoolKey memory key = _pool(h);
        Result memory r = _run(key, true, 1e15);
        assertEq(r.kind, REVERTED);
        assertGt(r.quotedOut, 0);
        assertGt(r.revertData.length, 0);
    }

    function test_gasHeavy_settledWithHighGas() public {
        address h = _hookAddr(Hooks.BEFORE_SWAP_FLAG);
        deployCodeTo("FixtureHooks.sol:GasHook", abi.encode(PM, 1_000), h);
        Result memory r = _run(_pool(h), true, 1e15);
        assertEq(r.kind, PROBED);
        assertGt(r.gasUsed, 300_000);
    }

    function test_gasHeavy_outOfGas() public {
        address h = _hookAddr(Hooks.BEFORE_SWAP_FLAG);
        deployCodeTo("FixtureHooks.sol:GasHook", abi.encode(PM, 8_000), h);
        Result memory r = _run(_pool(h), true, 1e15);
        assertEq(r.kind, REVERTED);
        assertGe(r.gasUsed, (GAS_LIMIT * 90) / 100);
    }

    function test_uninitializedPool_quoteFailed() public {
        PoolKey memory key =
            PoolKey(Currency.wrap(address(t0)), Currency.wrap(address(t1)), 500, 10, IHooks(address(0)));
        assertEq(_run(key, true, 1e15).kind, QFAILED);
    }

    function test_onlyOwner() public {
        PoolKey memory key =
            PoolKey(Currency.wrap(address(t0)), Currency.wrap(address(t1)), 500, 10, IHooks(address(0)));
        vm.prank(address(0xBAD));
        vm.expectRevert(AggyProbe.NotOwner.selector);
        probe.probe(key, true, 1, "", GAS_LIMIT);
        vm.prank(address(0xBAD));
        vm.expectRevert(AggyProbe.NotOwner.selector);
        probe.withdraw(address(t0), address(0xBAD), 1);
    }

    function test_withdraw() public {
        uint256 before_ = t0.balanceOf(address(this));
        probe.withdraw(address(t0), address(this), 5);
        assertEq(t0.balanceOf(address(this)) - before_, 5);
    }

    function test_insufficientGasReverts() public {
        PoolKey memory key =
            PoolKey(Currency.wrap(address(t0)), Currency.wrap(address(t1)), 500, 10, IHooks(address(0)));
        vm.expectRevert(AggyProbe.InsufficientGas.selector);
        probe.probe{gas: 500_000}(key, true, 1, "", GAS_LIMIT);
    }
}

/// Defensive guard: a real v4 hook cannot make the caller owe more than amountIn on exact input,
/// so InputExceeded is proven against a mock PoolManager.
contract MockPM {
    uint256 public extra;

    function setExtra(uint256 e) external {
        extra = e;
    }

    function unlock(bytes calldata data) external returns (bytes memory) {
        return IUnlockCallback(msg.sender).unlockCallback(data);
    }

    function swap(PoolKey memory, SwapParams memory p, bytes calldata) external view returns (BalanceDelta) {
        uint256 amountIn = uint256(-p.amountSpecified);
        // owes amountIn + extra of currency0, receives 1 of currency1
        return toBalanceDelta(-int128(int256(amountIn + extra)), int128(1));
    }

    function sync(Currency) external {}
    function settle() external payable returns (uint256) {
        return 0;
    }
    function take(Currency, address, uint256) external {}
}

contract MockQuoter {
    function quoteExactInputSingle(IV4Quoter.QuoteExactSingleParams memory) external pure returns (uint256, uint256) {
        return (1, 0);
    }
}

contract AggyProbeInputExceededTest is Test {
    function test_inputExceeded_reverted() public {
        MockPM pm = new MockPM();
        MockQuoter q = new MockQuoter();
        AggyProbe p = new AggyProbe(IPoolManager(address(pm)), IV4Quoter(address(q)), address(this));
        PoolKey memory key = PoolKey(Currency.wrap(address(1)), Currency.wrap(address(2)), 0, 1, IHooks(address(0)));

        pm.setExtra(1);
        vm.recordLogs();
        p.probe(key, true, 100, "", 2_000_000);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool found;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] == keccak256("SwapReverted(uint256,bytes,uint256)")) {
                (, bytes memory rd,) = abi.decode(logs[i].data, (uint256, bytes, uint256));
                assertEq(bytes4(rd), AggyProbe.InputExceeded.selector);
                found = true;
            }
        }
        assertTrue(found, "SwapReverted not emitted");
    }
}
