## Servers

|  | Version | Parts | Rows | Marks |
| :-- | :-- | --: | --: | --: |
| baseline | 26.3.71.3 | 4 | 8 000 000 | 984 |
| newest | 26.11.2.4 | 4 | 8 000 000 | 984 |
| embedded | 26.11.1.1 | — | — | — |

## Index use: baseline (26.3.71.3), defaults

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from set) | 11 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `and((ts in ['1767232800', +Inf)), (sym in ['S0042', 'S0042'])) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from omitted) | 10 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from set) | 01 | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `(ts in ['1767232800', +Inf)) 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from omitted) | 00 | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | set | 102 912 rows, 16 marks | 102 912 rows, 16 marks | yes | yes | `(sym in 3-element set) 16/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |

## Index use: baseline (26.3.71.3), enable_analyzer=0

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from set) | 11 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `and((ts in ['1767232800', +Inf)), (sym in ['S0042', 'S0042'])) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from omitted) | 10 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from set) | 01 | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `(ts in ['1767232800', +Inf)) 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from omitted) | 00 | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | set | 102 912 rows, 16 marks | 102 912 rows, 16 marks | yes | yes | `(sym in 3-element set) 16/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |

## Index use: baseline (26.3.71.3), enable_analyzer=1

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from set) | 11 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `and((ts in ['1767232800', +Inf)), (sym in ['S0042', 'S0042'])) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from omitted) | 10 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from set) | 01 | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `(ts in ['1767232800', +Inf)) 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from omitted) | 00 | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | set | 102 912 rows, 16 marks | 102 912 rows, 16 marks | yes | yes | `(sym in 3-element set) 16/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |

## Index use: newest (26.11.2.4), defaults

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 1 rows, 0 marks | **no** | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from set) | 11 | 8 192 rows, 1 marks | 8 192 rows, 1 marks | yes | yes | `and((ts in ['1767232800', +Inf)), (sym in ['S0042', 'S0042'])) 1/245` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from omitted) | 10 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from set) | 01 | 2 000 000 rows, 245 marks | 2 000 000 rows, 245 marks | yes | yes | `(ts in ['1767232800', +Inf)) 245/245` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from omitted) | 00 | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | set | 102 912 rows, 16 marks | 102 912 rows, 16 marks | yes | yes | `(sym in 3-element set) 16/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |

## Index use: newest (26.11.2.4), enable_analyzer=0

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 1 rows, 0 marks | **no** | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from set) | 11 | 8 192 rows, 1 marks | 8 192 rows, 1 marks | yes | yes | `and((ts in ['1767232800', +Inf)), (sym in ['S0042', 'S0042'])) 1/245` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from omitted) | 10 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from set) | 01 | 2 000 000 rows, 245 marks | 2 000 000 rows, 245 marks | yes | yes | `(ts in ['1767232800', +Inf)) 245/245` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from omitted) | 00 | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | set | 102 912 rows, 16 marks | 102 912 rows, 16 marks | yes | yes | `(sym in 3-element set) 16/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |

## Index use: newest (26.11.2.4), enable_analyzer=1

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 1 rows, 0 marks | **no** | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, 0 marks | 0 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from set) | 11 | 8 192 rows, 1 marks | 8 192 rows, 1 marks | yes | yes | `and((ts in ['1767232800', +Inf)), (sym in ['S0042', 'S0042'])) 1/245` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym set, from omitted) | 10 | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from set) | 01 | 2 000 000 rows, 245 marks | 2 000 000 rows, 245 marks | yes | yes | `(ts in ['1767232800', +Inf)) 245/245` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` (sym omitted, from omitted) | 00 | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | set | 102 912 rows, 16 marks | 102 912 rows, 16 marks | yes | yes | `(sym in 3-element set) 16/980` |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | omitted | 1 rows, 0 marks | 1 rows, 0 marks | yes | yes | no key condition |

## Index use: embedded (26.11.1.1), defaults

| Form | Parameter | Flagged form | Specialised form | Same marks | Same result | PrimaryKey condition, flagged |
| :-- | :-- | --: | --: | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` (the form of spec §10) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` (with a second criterion that is not on the key) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | set | 8 000 000 rows, 980 marks | 32 768 rows, 4 marks | **no** | yes | `true 980/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` (control: not a constant) | omitted | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks | yes | yes | `true 980/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (the form of spec §10) | omitted | 0 rows, ? marks | 0 rows, ? marks | yes | yes | no key condition |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | set | 65 536 rows, 8 marks | 65 536 rows, 8 marks | yes | yes | `or((sym in ['S0042', 'S0042']), (sym in ['S0007', 'S0007'])) 8/980` |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` (with a second criterion on the key) | omitted | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0007', 'S0007']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | set | 32 768 rows, 4 marks | 32 768 rows, 4 marks | yes | yes | `(sym in ['S0042', 'S0042']) 4/980` |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` (control: not a constant) | omitted | 0 rows, ? marks | 0 rows, ? marks | yes | yes | no key condition |

## Summary: forms that select the specialised form's marks, by server and analyzer

| Form | baseline, defaults | baseline, enable_analyzer=0 | baseline, enable_analyzer=1 | newest, defaults | newest, enable_analyzer=0 | newest, enable_analyzer=1 | embedded, defaults |
| :-- | :-- | :-- | :-- | :-- | :-- | :-- | :-- |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `(0 = {_chdf_set_sym:UInt8} OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `(sym = {sym:String} OR {_chdf_set_sym:UInt8} = 0)` | folds | folds | folds | folds | folds | folds | folds |
| `(NOT {_chdf_set_sym:UInt8} OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `({_chdf_set_sym:Bool} = false OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `(NOT {_chdf_set_sym:Bool} OR sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `if({_chdf_set_sym:UInt8}, sym = {sym:String}, 1)` | folds | folds | folds | folds | folds | folds | folds |
| `if({_chdf_set_sym:UInt8} = 1, sym = {sym:String}, true)` | folds | **no**: set 980 vs 4 marks | folds | folds | folds | folds | folds |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND qty >= 0` | folds | folds | folds | folds | folds | folds | folds |
| `(materialize({_chdf_set_sym:UInt8}) = 0 OR sym = {sym:String})` | **no**: set 980 vs 4 marks | **no**: set 980 vs 4 marks | **no**: set 980 vs 4 marks | **no**: set 980 vs 4 marks; omitted 980 vs 0 marks | **no**: set 980 vs 4 marks; omitted 980 vs 0 marks | **no**: set 980 vs 4 marks; omitted 980 vs 0 marks | **no**: set 980 vs 4 marks |
| `({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `sym = 'S0007' OR ({_chdf_set_sym:UInt8} = 1 AND sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `(materialize({_chdf_set_sym:UInt8}) = 1 AND sym = {sym:String})` | folds | folds | folds | folds | folds | folds | folds |
| `({_chdf_set_sym:UInt8} = 0 OR sym = {sym:String}) AND ({_chdf_set_from:UInt8} = 0 OR ts >= {from:DateTime64(3, 'UTC')})` | folds | folds | folds | folds | folds | folds | — |
| `({_chdf_set_syms:UInt8} = 0 OR sym IN {syms:Array(String)})` | folds | folds | folds | folds | folds | folds | — |

## The form of spec §10 on each seal target


baseline (26.3.71.3)

| Target | flagged, set | specialised, set | flagged, omitted | specialised, omitted |
| :-- | --: | --: | --: | --: |
| direct | 32 768 rows, 4 marks | 32 768 rows, 4 marks | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks |
| views | 32 768 rows, 4 marks | 32 768 rows, 4 marks | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks |
| handlers | 32 768 rows, 4 marks | 32 768 rows, 4 marks | 8 000 000 rows, 980 marks | 8 000 000 rows, 980 marks |

newest (26.11.2.4)

| Target | flagged, set | specialised, set | flagged, omitted | specialised, omitted |
| :-- | --: | --: | --: | --: |
| direct | 32 768 rows, 4 marks | 32 768 rows, 4 marks | 1 rows, 0 marks | 1 rows, 0 marks |
| views | 32 768 rows, 4 marks | 32 768 rows, 4 marks | 1 rows, 0 marks | 1 rows, 0 marks |
| handlers | 32 768 rows, 4 marks | 32 768 rows, 4 marks | 1 rows, 0 marks | 1 rows, 0 marks |

## An unset substitution

| Target | Request | baseline | newest | embedded |
| :-- | :-- | :-- | :-- | :-- |
| direct | a query with one substitution, nothing sent | error 456 | error 456 | — |
| direct | specialised form, value not sent | error 456 | error 456 | — |
| direct | flagged form, flag 0, value not sent | error 456 | error 456 | — |
| direct | flagged form, flag not sent, value sent | error 456 | error 456 | — |
| direct | flagged form, nothing sent | error 456 | error 456 | — |
| direct | flagged form, flag 0, value sent as the empty string (accepted: the control) | accepted | accepted | — |
| direct | flagged form under EXPLAIN, flag 0, value not sent | error 456 | error 456 | — |
| views | flagged view, flag 0, value not given | error 456 | error 456 | — |
| views | flagged view, flag not given, value given | error 456 | error 456 | — |
| views | flagged view, no arguments | error 51 | error 51 | — |
| views | specialised view, no arguments | error 51 | error 51 | — |
| views | flagged view, flag 0, value given as the empty string (accepted: the control) | accepted | accepted | — |
| handlers | flagged handler, flag 0, value not sent | error 456 | error 456 | — |
| handlers | flagged handler, flag not sent, value sent | error 456 | error 456 | — |
| handlers | flagged handler, nothing sent | error 456 | error 456 | — |
| handlers | specialised handler, nothing sent | error 456 | error 456 | — |
| handlers | flagged handler, flag 0, value sent as the empty string (accepted: the control) | accepted | accepted | — |
| direct | a query with one substitution, nothing bound | — | — | error 456 |

Messages:

- baseline direct 456: Substitution `x` is not set. (UNKNOWN_QUERY_PARAMETER)
- baseline direct 456: Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- baseline direct 456: Substitution `_chdf_set_sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- baseline views 456: Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- baseline views 456: Substitution `_chdf_set_sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- baseline views 51: Empty list of columns in projection. In scope SELECT * FROM exp_e8.q_flagged. (EMPTY_LIST_OF_COLUMNS_QUERIED)
- baseline views 51: Empty list of columns in projection. In scope SELECT * FROM exp_e8.q_present. (EMPTY_LIST_OF_COLUMNS_QUERIED)
- baseline handlers 456: Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- baseline handlers 456: Substitution `_chdf_set_sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest direct 456: Substitution `x` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest direct 456: Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest direct 456: Substitution `_chdf_set_sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest views 456: Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest views 456: Substitution `_chdf_set_sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest views 51: Empty list of columns in projection. In scope SELECT * FROM exp_e8.q_flagged. (EMPTY_LIST_OF_COLUMNS_QUERIED)
- newest views 51: Empty list of columns in projection. In scope SELECT * FROM exp_e8.q_present. (EMPTY_LIST_OF_COLUMNS_QUERIED)
- newest handlers 456: Substitution `sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- newest handlers 456: Substitution `_chdf_set_sym` is not set. (UNKNOWN_QUERY_PARAMETER)
- embedded direct 456: Code: 456. DB::Exception: Substitution `x` is not set. (UNKNOWN_QUERY_PARAMETER)
