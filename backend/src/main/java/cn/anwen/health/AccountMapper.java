package cn.anwen.health;

import com.baomidou.mybatisplus.annotation.*;
import com.baomidou.mybatisplus.core.mapper.BaseMapper;
import org.apache.ibatis.annotations.*;

@TableName("accounts")
class Account {
    @TableId(type = IdType.INPUT)
    public String owner;
    public String code;
    public long created;
    public long memberUntil;
    public long revision;
}

@Mapper
interface AccountMapper extends BaseMapper<Account> {
    @Select("SELECT * FROM accounts WHERE owner=#{owner} FOR UPDATE")
    Account lock(String owner);
}
