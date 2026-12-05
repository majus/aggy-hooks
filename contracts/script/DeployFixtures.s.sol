// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IHooks} from "v4-core/interfaces/IHooks.sol";
import {IPoolManager} from "v4-core/interfaces/IPoolManager.sol";
import {Hooks} from "v4-core/libraries/Hooks.sol";
import {PoolKey} from "v4-core/types/PoolKey.sol";
import {Currency} from "v4-core/types/Currency.sol";
import {ModifyLiquidityParams} from "v4-core/types/PoolOperation.sol";
import {PoolModifyLiquidityTest} from "v4-core/test/PoolModifyLiquidityTest.sol";
import {IV4Quoter} from "v4-periphery/src/interfaces/IV4Quoter.sol";

import {AggyProbe} from "../src/AggyProbe.sol";
import {MockToken} from "../src/fixtures/MockToken.sol";
import {FeeHook, HonestHook, RevertingHook, GasHook} from "../src/fixtures/FixtureHooks.sol";

/// Deploys AggyProbe, two test tokens, the fixture hooks (CREATE2, mined to the right flag bits)
/// and one initialised, funded pool per fixture on Unichain Sepolia.
///
///   forge script script/DeployFixtures.s.sol --rpc-url $RPC_UNICHAIN_SEPOLIA \
///     --private-key $DEPLOYER_KEY --broadcast
///
/// env: PROBE_WALLET_ADDRESS (owner of AggyProbe)
contract DeployFixtures is Script {
    IPoolManager constant PM = IPoolManager(0x00B036B58a818B1BC34d502D3fE730Db729e62AC);
    IV4Quoter constant QUOTER = IV4Quoter(0x572B9cDBcd8c2b8F3Fe849B9d250F35284455d7f);
    PoolModifyLiquidityTest constant LIQ = PoolModifyLiquidityTest(0x5fa728C0A5cfd51BEe4B060773f50554c0C8A7AB);
    address constant CREATE2_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 constant SQRT_1_1 = 79228162514264337593543950336;
    uint160 constant FLAG_MASK = 0x3FFF;

    MockToken t0;
    MockToken t1;

    function run() external {
        address probeWallet = vm.envAddress("PROBE_WALLET_ADDRESS");

        vm.startBroadcast();
        AggyProbe probe = new AggyProbe(PM, QUOTER, probeWallet);

        MockToken a = new MockToken("Aggy Test USD", "tUSD");
        MockToken b = new MockToken("Aggy Test ETH", "tETH");
        (t0, t1) = address(a) < address(b) ? (a, b) : (b, a);
        t0.mint(msg.sender, 1e27);
        t1.mint(msg.sender, 1e27);
        t0.mint(address(probe), 1e24);
        t1.mint(address(probe), 1e24);
        t0.approve(address(LIQ), type(uint256).max);
        t1.approve(address(LIQ), type(uint256).max);

        console.log("AggyProbe", address(probe));
        console.log("token0", address(t0), t0.symbol());
        console.log("token1", address(t1), t1.symbol());

        _pool("no-hook", address(0));
        _pool("honest", _deploy(type(HonestHook).creationCode, abi.encode(PM), Hooks.AFTER_SWAP_FLAG));
        _pool("fixed-fee", _deployFee(100, false, 0, false, address(0)));
        _pool("size-dir-fee", _deployFee(100, false, 1e16, true, address(0)));
        _pool("sender-aware-fee", _deployFee(300, false, 0, false, address(QUOTER)));
        address rebate = _deployFee(200, true, 0, false, address(QUOTER));
        t0.mint(rebate, 1e22);
        t1.mint(rebate, 1e22);
        _pool("sender-aware-rebate", rebate);
        _pool(
            "reverting",
            _deploy(type(RevertingHook).creationCode, abi.encode(PM, address(QUOTER)), Hooks.BEFORE_SWAP_FLAG)
        );
        _pool("gas-heavy", _deploy(type(GasHook).creationCode, abi.encode(PM, uint256(1_000)), Hooks.BEFORE_SWAP_FLAG));
        _pool("gas-oog", _deploy(type(GasHook).creationCode, abi.encode(PM, uint256(8_000)), Hooks.BEFORE_SWAP_FLAG));
        vm.stopBroadcast();
    }

    function _deployFee(uint256 bps, bool rebate, uint256 minIn, bool z4o, address quoterAware)
        internal
        returns (address)
    {
        return _deploy(
            type(FeeHook).creationCode,
            abi.encode(PM, bps, rebate, minIn, z4o, quoterAware),
            Hooks.AFTER_SWAP_FLAG | Hooks.AFTER_SWAP_RETURNS_DELTA_FLAG
        );
    }

    /// Mines a salt so the CREATE2 address carries exactly `flags` in its low 14 bits, then deploys.
    function _deploy(bytes memory creationCode, bytes memory args, uint160 flags) internal returns (address hook) {
        bytes memory initCode = abi.encodePacked(creationCode, args);
        bytes32 initHash = keccak256(initCode);
        bytes32 salt;
        for (uint256 i; i < 1_000_000; ++i) {
            salt = bytes32(i);
            hook = address(
                uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2_DEPLOYER, salt, initHash))))
            );
            if (uint160(hook) & FLAG_MASK == flags) break;
            hook = address(0);
        }
        require(hook != address(0), "no salt found");
        if (hook.code.length == 0) {
            (bool ok,) = CREATE2_DEPLOYER.call(abi.encodePacked(salt, initCode));
            require(ok && hook.code.length > 0, "create2 failed");
        }
    }

    function _pool(string memory name, address hook) internal {
        PoolKey memory key =
            PoolKey(Currency.wrap(address(t0)), Currency.wrap(address(t1)), 3000, 60, IHooks(hook));
        PM.initialize(key, SQRT_1_1);
        LIQ.modifyLiquidity(
            key, ModifyLiquidityParams({tickLower: -6000, tickUpper: 6000, liquidityDelta: 1e22, salt: 0}), ""
        );
        console.log(string.concat("pool ", name), hook);
    }
}
