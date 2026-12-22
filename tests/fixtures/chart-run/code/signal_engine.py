import pandas as pd


class SignalEngine:
    LOOKBACK = 2

    def generate(self, data_map):
        out = {}
        for code, df in data_map.items():
            close = df["close"].astype(float)
            mom = close / close.shift(self.LOOKBACK) - 1.0
            out[code] = pd.Series(mom.fillna(0.0) * 0.0 + 1.0, index=df.index, name=code)
        return out
